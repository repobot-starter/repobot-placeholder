# Exemplars

Finished work of ours that shows what good looks like in each category, and
gives reviewers their scale. The first images are the console kit's own
screens (`console/console-kit/`, captured from `/theme/console`); the
product exemplars below are described but not yet captured, and
`index.json` carries the category minimums and recipe region lists the
scripts use.

How to use an exemplar: read the one for your category before drawing
directions. Take its structure, proportions, density and how real its
content is. Never take its name, mark, palette, type pairing, copy or
invented world: a direction too close to an exemplar's tokens fails DX3.
Exemplars are a floor, not a target.

## What goes here

```
docs/design/exemplars/
  index.json                         categories, minimum screens, recipe regions, anchors, tokens
  <category>/<exemplar>/
    README.md                        at most 40 lines: what it is, three lessons, the region map
    <screen>.html                    the mockup or a static capture (self-contained)
    <screen>-<390|1440>.jpg          one screenshot per width, at most 200 kB each
    regions.json                     data-region names and boxes per screen
    anchor.json                      {"score": 44, "per_criterion": {...}} for reviewer calibration
  _plain/<category>-<n>.jpg          known-plain anchors with their scores
```

Budget: the whole library under 6 MB (JPEG, two widths, at most four screens
per exemplar, at most three exemplars per category). When images land, list
each anchor in `index.json` under `anchors.<kind>` as
`{ "file": "<path in this folder>", "score": 44 }` and each exemplar's tokens
under `tokens`; `design:review-pack` and DX3 pick them up with no code change.

## First index (to be captured)

**Console.** The zfreight and zpdf consoles (shipments home, a list, the add
dialog, the rail folded; templates with versions; filtered documents), Alder's
today page and shipment record, and the Wend dispatch lists (drivers, surge,
surge edit). Teaches: one topic per page with one primary action and one
table; quiet chrome (a rail that never moves, hairlines, status as a dot and a
word, mono ids); navigation that follows the customer's work.

**Consumer phone app.** The Wend rider flow (home, fares, approach, trip,
receipt, history) and driver flow, in two characters (warm paper with an
ultramarine route; a midnight ground with an apricot accent). Teaches: the
category's object fills the screen, one bottom sheet carries the state, one
full-width action says what happens and what it costs; a believable world
whose fares agree from list to receipt; structure and look are separate
decisions.

**Landing page.** The Wend landing in both characters, Timbereye's dark
instrument marketing, and the zfreight and zpdf home pages. Teaches: the
product is the picture (real screens in device frames, real calls with real
output); the first screen is one sentence, one line and one thing to do; few
sections, each with substance.

**Live operations.** Wend dispatch (live view, trip detail) and Alder
dispatch. Teaches: a strip of numbers, a queue ordered by urgency, a
full-bleed stage, a drawer for the selected item; status colour is the only
colour that moves; every waiting item carries its action on the row.

**Docs.** The zpdf and zfreight docs. Teaches: sections fixed on the left, an
article no wider than 860 px, "on this page" on the right; every call in one
dark box with the same client tabs, and what comes back shown under it.

**Plain anchors.** Screens from a starter-default build (a map in a card with
form selects under it and no primary action in view; a dispatch page with a
mostly empty side panel and tinted pills), scored low, for scale.

**Not yet covered.** Marketplace and single-purpose tool: use consumer plus
console, or landing plus a real rendered result, until a benchmark run earns
a place here.
