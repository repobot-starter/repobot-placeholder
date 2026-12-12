# Console kit (the starter's own console)

The console kit (`@ui/console`) rendered at `/theme/console` with the
starter's default theme, over an invented world: Wrenfield, a same-day
courier API in the made-up city of Port Ashby. It is the console look we
iterated across our own products, so it shows the structure our consoles
share; the palette and type are the starter default, which your direction
replaces.

Screens: `home` (page head, four numbers with a line of context, the table
of what needs you), `list` (one card: toolbar, table, pager with the row
range; actions at the row's edge), `new` (create in a dialog: grouped fields,
the error under its field, Cancel then the primary action), `record` (back,
title with status, id in mono, facts, journey and details). Each at 1440 and
390; `home-dark` is the same home in the dark theme.

Three lessons:

1. One topic per page: a title, one line, one primary action, then the work.
2. Quiet chrome: a rail that never moves and folds by its mark, hairlines
   instead of shadows, status as a dot and a word, ids in mono.
3. Every list has its states and its phone form: rows become labelled
   blocks at 390, the toolbar wraps, the dialog takes the width.

Regions (`regions.json`): `page-head`, `stats`, `list`, `toolbar`, `table`,
`pager`, `facts`, `sections`.

Take the structure; choose your own palette, type and name.
