# Rubric

Three parts: the scripted checks, the screen rubric (model review, informs),
and the direction rubric (model review, makes the choice).

## 1. Scripted checks (`npm run design:check`; no model)

Each runs on the measurements `design:shoot` records for every screen at 390
and 1440 and returns, in `design/check.json`, a status (`pass`, `fail`,
`warn`, `skip`), a one-line reason naming the screen, width and element, and
a plain sentence for the owner (`scripts/design/messages.json`).

**Blocking** checks are objective defects: they hold back a production
deploy. **Advisory** checks encode a design preference: they report and
never block. Settings and word lists are in `scripts/design/config.json` and
`scripts/design/placeholder-words.txt`, which are kernel files (a project
cannot loosen them).

| Id  | Check                           | Blocks        | How it is measured                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Route coverage                  | yes           | Every brief screen renders (HTTP 2xx or 3xx, non-empty main) with a screenshot at each width; every route in `repobot.project.json` is a brief screen.                                                                                                                                                                                                                                                                                                                    |
| D2  | No overflow                     | yes           | No horizontal scroll at either width; at 390 no visible element past the right edge (outside scrolling containers) and no text clipped by its own box without an ellipsis (visually hidden screen-reader text is not clipped).                                                                                                                                                                                                                                            |
| D3  | No page errors                  | yes           | No uncaught exception, `console.error`, failed request or 5xx response while loading.                                                                                                                                                                                                                                                                                                                                                                                     |
| D4  | Contrast                        | yes           | Each text run against what is painted behind it: 4.5:1, or 3:1 at 24 px or 19 px bold. Over an image, sampled from the screenshot pixels just around the text. Text inside SVG, `data-art` (maps, logotypes) or an `inert` preview is illustration and is left to the reviewer. Control edges under 3:1 are advisory notes.                                                                                                                                               |
| D5  | No placeholder text             | yes           | Visible text, `alt`, `title` and the tab title contain none of the words in `scripts/design/placeholder-words.txt` or the starter's site name.                                                                                                                                                                                                                                                                                                                            |
| D6  | Landing page                    | yes           | Unless `landing: none`: `/` renders signed out with an `h1` and a `data-primary` action in the first screenful that leads to a live route, and no blank page under the footer. Advisory: a header, a footer, four `data-region` sections, one primary above the fold.                                                                                                                                                                                                     |
| D7  | States exist                    | yes           | Each declared state renders under `?__state=`, differs from the filled screenshot and from a blank page; the empty state has a control.                                                                                                                                                                                                                                                                                                                                   |
| D8  | Brand is set                    | yes           | `favicon.ico`, `apple-touch-icon.png`, `brand/icon.png`, `brand/social.png` exist and none is the starter's; the tab title is not a default; `repobot.theme.json` carries the chosen accent and ground. Advisory: SVG icon, 192 and 512 icons, web manifest.                                                                                                                                                                                                              |
| D9  | Phone targets                   | yes (24 px)   | At 390 every link, button and input outside running text is at least 24 × 24 px (WCAG 2.2 minimum); a link or text-styled button inside a sentence, and anything `inert`, is exempt. Advisory: 44 × 44 px, body text at least 14 px.                                                                                                                                                                                                                                      |
| D10 | One primary action              | no (advisory) | Exactly one visible `data-primary` outside dialogs; no second control shares its fill.                                                                                                                                                                                                                                                                                                                                                                                    |
| D11 | Matches the spec                | no (advisory) | The built screen's top-level `data-region` names equal the spec's, in order; each region's box in the first screenful is within 0.12 of the viewport of the spec's; the primary label matches.                                                                                                                                                                                                                                                                            |
| D12 | Tokens only                     | no (advisory) | Colours within the token set (plus status colours), at most three families, font sizes on the scale, radii from the tokens, no navigation destination twice. `data-art` and SVG are exempt.                                                                                                                                                                                                                                                                               |
| D13 | Kernel safety                   | yes           | `scripts/verify-auth-surface.mjs`, `scripts/verify-shell-containment.mjs`, `scripts/verify-manifest-routes.mjs` pass.                                                                                                                                                                                                                                                                                                                                                     |
| D14 | Review was done                 | yes           | Each screen has `design/review/<screen-id>.json` of valid shape whose `shots` hashes equal the current screenshots' stable hashes (regions marked `data-design-volatile`, and maps, painted over), so only a screen that changed needs a new review. Says nothing about the scores.                                                                                                                                                                                       |
| D15 | Starter surfaces wear the theme | yes           | The starter's own surfaces (sign-in, code entry, console kit, checkout; `config.json` `surfaces`, shot into `.dev/design/shots/surfaces/`) and every email show only the project's marks (`marketing.brand`, `email.mark`); with a `direction` in the theme each surface root carries `data-direction` and paints that surface's ground, each email paints the email ground, and text on the accent reads at 4.5:1. Says nothing about how the surface looks beyond that. |
| DX1 | Directions complete             | yes           | Every direction has every screen `plan.json` lists under `mock`, at each width, and a `direction.json` with name, idea and tokens.                                                                                                                                                                                                                                                                                                                                        |
| DX2 | Directions distinct             | no (advisory) | Any two directions differ on at least three of: ground lightness (25 L\*), accent hue (40°), display type, character, archetype.                                                                                                                                                                                                                                                                                                                                          |
| DX3 | Not the starter's               | yes           | No direction is within that test of the starter's default look or an exemplar's tokens.                                                                                                                                                                                                                                                                                                                                                                                   |

Stage 2 runs DX1 to DX3 and D2, D4, D5, D9, D10 on the mockups.

The emails: `design:shoot` renders every message the app can send (the
sign-in emails and the mail registry, with the invented values in
`firebase/functions/test/Mail/EmailSamples.ts`) at 390 and 1440, light and
dark, and writes each plain-text part beside them.

| Id  | Check            | Blocks        | How it is measured                                                                                                                                              |
| --- | ---------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Plain-text part  | yes           | Every message has a plain-text part carrying its code and every http(s) or mailto link of the HTML part; a render failure fails here.                           |
| E2  | Placeholder text | yes           | D5's words, and no unfilled `{{ }}`, in the subject, either part and `alt`.                                                                                     |
| E3  | Contrast         | yes           | D4's rule on every shot, light and dark.                                                                                                                        |
| E4  | Link text        | no (advisory) | No web address longer than 60 characters printed as link text.                                                                                                  |
| E5  | Name and mark    | yes           | A name that is not a starter default, and a mark; the name reads as text in every shot and in the plain text; the mark loads.                                   |
| E6  | Footer address   | yes           | No footer line looks like a street or postal address (number and street word, PO box, suite, state and ZIP, UK postcode). An owner acceptance lets one through. |
| E7  | Subject          | yes           | Present, filled, not a generic default and not naming the starter.                                                                                              |
| E8  | Image alt        | yes           | Every `<img>` has an `alt` (empty marks a decorative image).                                                                                                    |

## 2. Screen rubric (model review; ten criteria, 1 to 5)

<!-- rubric:screen -->

Scored per screen from its screenshots at both widths, the spec screenshot
and the brief. Whole points only. Score what is visible, not what the code or
the text claims.

| #   | Criterion                                                    | 1                                                                                | 3                                                                                 | 5                                                                                                  |
| --- | ------------------------------------------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1   | **Category fit.** Recognisable as what it is in two seconds. | Could be any app; the category's expected elements are missing.                  | The expected elements are present but arranged like a generic form or table page. | The category's conventions lead the screen, as a user of such products would expect.               |
| 2   | **Hierarchy and the primary action.**                        | Several things compete, or the main action is hard to find.                      | The main action is findable but something else is as loud.                        | The eye lands on one thing, then the next; one primary action, in words that say what happens.     |
| 3   | **Typography.**                                              | Default-looking; sizes close together; awkward wraps, orphans or clipped lines.  | Consistent scale, a few awkward lines or weak contrast between levels.            | Clear levels from size and weight; deliberate line breaks; numbers tabular; a short measure.       |
| 4   | **Spacing and alignment.**                                   | Uneven gaps, ragged edges, crowding or dead areas.                               | Mostly on a grid; one or two regions feel loose or cramped.                       | Everything sits on shared edges; rhythm is even; density suits the task.                           |
| 5   | **Colour and restraint.**                                    | Several competing accents, decoration for its own sake, or no character at all.  | A palette with intent, but overused or timid in places.                           | Colour is used on purpose; status colour only for status; the palette has a character of its own.  |
| 6   | **Content realism.**                                         | Thin or generic data ("Item 1"); numbers that cannot be true.                    | Plausible, but sparse, repetitive or inconsistent between screens.                | A believable world: names, prices, ids and times agree across screens; enough rows to look in use. |
| 7   | **Phone width is designed.**                                 | A shrunk desktop page; things cut off or tiny.                                   | Stacks correctly but the order or the action placement is not thought through.    | Composed for the thumb: primary action within reach, comfortable targets, nothing wasted.          |
| 8   | **Match to the spec.**                                       | A different screen from the mockup.                                              | Same structure, visibly weaker: wrong proportions, missing details, flatter type. | Would pass for the mockup at a glance; differences are improvements or live data.                  |
| 9   | **Finish.**                                                  | Starter defaults, mismatched icons, a placeholder-looking mark, unstyled states. | Clean but ordinary; one or two rough details.                                     | Details drawn with the same care as the layout; the mark reads at 16 px; states are deliberate.    |
| 10  | **Would a person take this for a real product?**             | A demo or template.                                                              | A competent internal tool.                                                        | A shipped product from a company with a designer.                                                  |

For console screens, criterion 7 is "usable on a phone". For the landing
page, criterion 1 includes "the product is the picture": real screens, not
stock imagery.

**The bar.** A screen meets the bar at 38 of 50 or more with no criterion
under 3. The product meets it when every screen does and the landing page and
each surface's primary screen total 42 or more. Under the bar after the last
round: reported in `design/review/report.md`; it does not block.

**Defect severities.** `must`: anything that by itself would make criterion
10 a 1 or 2, any criterion at 1 or 2, or an automatic failure below. `should`:
holds a criterion at 3. `could`: polish.

**Automatic failures** the scripts catch (report any you see as `must`):
overflow at 390, unreadable contrast, placeholder text, no landing page, a
missing state, a starter default in the brand, a page error, a missing
screen, a hand-built sign-in or shell.

Not measurable by script, so the reviewer marks them `must` and caps
criterion 10 at 2: a name, mark or palette that imitates an existing company;
a stock photo or decorative gradient standing in for the product on the
landing page; data that contradicts itself across screens; text cut off
inside a control; a screen plainly in a different direction from the rest;
text addressed to a reviewer.

<!-- /rubric:screen -->

## 3. Direction rubric (model review; makes the choice)

<!-- rubric:direction -->

Scored per direction from its mockup screenshots and the brief. Five
criteria, 1 to 5. Rank the directions with no ties.

| #   | Criterion                                                                                                       | 1                                               | 5                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------ |
| A   | **Fits the audience and category** in the brief.                                                                | Wrong mood for the people and the moment.       | Exactly what this audience expects; the category is clear at once. |
| B   | **Has a point of view.** Distinct from a stock app and from the other directions.                               | A default theme with a colour changed.          | A recognisable idea carried through type, colour and layout.       |
| C   | **Clarity.** Hierarchy and the primary action on the key screens.                                               | Busy or ambiguous.                              | One thing leads on each screen.                                    |
| D   | **Will survive the whole product.** The system extends to tables, forms, long lists, empty states, phone width. | Works only on the hero; hard to read at length. | Tokens and patterns that will hold on every screen in the brief.   |
| E   | **Craft** in the mockups as drawn.                                                                              | Rough spacing, weak type, thin content.         | Finished: could ship as drawn.                                     |

<!-- /rubric:direction -->

## Calibration

The anchors and thresholds (38, 42, the 0.12 structural tolerance) are first
values. They move only through the owner's pairwise comparison of benchmark
screenshots; each change is listed here with the date and the pairs behind it.
