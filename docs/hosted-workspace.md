# Hosted workspace (Spaceboy's browser workspace)

The full rules; `AGENTS.md` has the short version.

Skip this whole section when you work from your own machine with your own
tools (the command-line flow in "Start here"): there you run git, installs,
builds and servers yourself. These rules apply only when this repo runs
inside a Spaceboy workspace (streamed browser next to chat):

- The dev stack is **already running** with hot reload; edits appear in the
  user's preview automatically — including edits to the root manifests
  (`repobot.project.json`, `repobot.theme.json`, `packs/active.json`), which
  trigger a **full page reload**, not an HMR patch. A screenshot taken during
  that reload catches a loading spinner or the previous page — wait for the
  page to finish loading before screenshotting or concluding the content is
  stale; the manifest reload is reliable. Do not start/stop servers, run
  builds, or `npm install` unless explicitly asked.
- Do not run `git` commands in the hosted workspace; the platform commits
  and pushes automatically after each request. (From your own machine you
  commit yourself, then `spaceboy push`.)
- Keep final summaries to one or two sentences.
- Write progress updates and summaries for the app's owner, not for an
  engineer — they are often non-technical (sometimes a kid building a game).
  Describe what is changing in their app in plain words ("Making the race
  track scroll", "Fixing the countdown"), never internal mechanics like
  tests, APIs, refactors, test hooks, or file names. If the user talks shop,
  you can match them.
- You can create images with your image generation tool (logos, icons,
  sprites, backgrounds, illustrations). When the user asks for an image —
  for the app or just for themselves — generate it and save it inside the
  project (e.g. `web/app/public/`) with a descriptive filename. The platform
  attaches images you create to your chat reply automatically, so don't
  apologize about not being able to show them.
- When the user attaches a screenshot or mockup of a page and asks you to
  match it, that image is a **design spec**, not an asset. Recreate the
  layout in HTML/CSS — never paste the attached file into the page as an
  `<img>` or background (`docs/landing.md`, Matching an uploaded screenshot).
- For image _processing_ (cropping a logo, removing a background, slicing
  artwork into cells, deriving favicons, sampling a design's exact hex
  palette with `palette`), use `npm run image -- <verb>` (run it bare for
  usage) instead of hand-writing pixel math — it computes crop geometry from
  the image content and refuses operations that would cut artwork badly.
- For _photographs and other large page imagery_ (galleries, full-bleed
  heroes, collection covers — anything a customer would upload at camera
  resolution), run the original through
  `npm run image -- responsive <file> --out-dir web/app/public/<dir>`:
  it emits sized WebP variants plus a paste-ready media entry with
  intrinsic `width`/`height` and a `srcSet`. Never commit a raw camera
  file into a media slot — without the dimensions the page loses its
  layout-shift-free loading, and phones download desktop-sized files
  (`docs/landing.md`, "The photography-grade set").
- For the _brand kit_, one command does the whole job:
  `npm run brand:generate` renders the mark, wordmark (in the direction's
  display font), app icon, favicons, social card and email mark from one
  spec (`repobot.theme.json` `brand.kit`: `name`, `mark` (an SVG file),
  optional `wordmark`, `font`, `ink`, `tile`, `social`; see
  `scripts/brand/brand-kit.mjs`) under `web/app/public/brand/` with
  content-hashed names, and stamps `marketing.brand` and `email.mark` into
  `repobot.project.json`. `--name`, `--color`, `--svg` still override. Then
  `npm run codegen:emails`. Never hand-write render scripts for this.
- To verify a page actually works — renders without crashes, console errors,
  or dead requests — run `npm run page:check -- /route` (multiple routes at
  once are fine). It drives the pod's own Chromium against the running dev
  stack, prints every page error and failed request, and drops a full-page
  screenshot under `.dev/page-check/`. When matching an attached design, add
  `--compare <spec image> --width <design viewport>` to get one labeled
  design-vs-build side-by-side PNG. Never hand-roll browser automation or
  install playwright/puppeteer for this; the browser and its driver are
  already on the machine.
- Platform work beyond this repo (sign-in methods, integrations, billing,
  scheduled platform tasks) is yours to propose, not refuse: when the
  `repobot` CLI is available (workspace sessions run logged in with a
  project-scoped key), run `repobot actions list` to discover what the
  platform can do right now (the catalog is the source of truth — never
  enumerate capabilities from memory or say a capability doesn't exist
  without checking), then `repobot actions propose` to put a confirmation
  card in this chat. Nothing executes until the user confirms the card;
  never redirect the user to another chat or dashboard for something the
  catalog covers.
- Some catalog actions do their own implementation work on confirm — the
  action's description says so. Sign-in methods (`SET_AUTH_METHODS`) are
  the canonical case: confirming that one card enables the AUTH capability
  and launches the platform's own wiring run. For those, propose the card
  and stop — do not also implement that capability in this repo yourself,
  even when the project lacks it entirely; session-side wiring duplicates
  the metered run the confirmation launches, on a different line than that
  run builds from. Frame your reply around the card as the step that does
  the job, never as a follow-up to work you already did.
