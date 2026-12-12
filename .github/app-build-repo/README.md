# Platform build repository workflows

These workflows are NOT run in a project repository (GitHub only runs files
directly in `.github/workflows/`). They are the contents of the Spaceboy
platform's own build repository, where iOS and Android builds run for
organizations on per-project billing. Those organizations have GitHub Actions
off on their own repositories, so a project cannot change the runner, the
number of jobs or the timeout of a build it is charged for.

Setting the build repository up (an operator, once; the platform repository's
iOS builds doc has the full checklist):

1. Create a private repository in the platform's GitHub organization. No
   customer, workspace or agent credential gets access to it.
2. Copy `workflows/ios-build.yml` and `workflows/android-build.yml` into its
   `.github/workflows/` on the default branch. Add no repository or
   organization secrets: each build's secrets live in its own environment
   (`build-<build id>`), created before dispatch and deleted when the build
   ends.
3. Set the repository's Actions "Workflow permissions" to read-only (the
   workflows also declare `permissions: {}`).

Both workflows pin their actions by commit, never cache, and run one build
at a time per build id (a `concurrency` group); the run-name ends with the
build id, which is how the platform finds a run.

Keep these files in step with `.github/workflows/ios-build.yml` and
`.github/workflows/android-build.yml`; `scripts/app-build-repo.test.mjs`
checks the invariants that bound cost and isolate secrets.
