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
   `.github/workflows/`, and `ios-sign/` (all of it) to `ios-sign/` at the
   repository root, on the dispatch branch. Add no repository or
   organization secrets: each build's secrets live in its own environments
   (`build-<build id>` for the job that runs the project's code, and for
   iOS `build-<build id>--sign` for the signing job), created before
   dispatch with a deployment branch policy that admits only the dispatch
   branch, and deleted when the build ends.
3. Set the repository's Actions "Workflow permissions" to read-only (the
   workflows also declare `permissions: {}`; only the iOS sign job reads
   this repository, for `ios-sign/`).
4. Protect the dispatch branch: pull requests with an approving review
   required, applied to administrators too, no force pushes or deletion.
   Keep write access to the repository to the platform's operators. The
   environments' branch policy is only as strong as this protection: whoever
   can change `ios-sign/` or the workflow on that branch can read the
   signing secrets of the builds that run after.

iOS signing never runs on the runner that ran the project's code: the
`archive` job builds an unsigned (ad-hoc signed) archive with only a
checkout token; the `sign` job, on a fresh runner, runs only `ios-sign/`
from this repository at the workflow's own commit (`check_archive.py`, then
`sign-and-export.sh`, then the pinned fastlane in `ios-sign/Gemfile.lock`
for the upload) with the identity in a temporary keychain.

Both workflows pin their actions by commit, never cache, and run one build
at a time per build id (a `concurrency` group); the run-name ends with the
build id, which is how the platform finds a run.

Keep these files in step with `.github/workflows/ios-build.yml` and
`.github/workflows/android-build.yml`; `scripts/app-build-repo.test.mjs`
checks the invariants that bound cost and isolate secrets.
