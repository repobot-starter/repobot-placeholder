# Kernel changelog

One entry per `kernel-contract.json` version that changes what a project
gets from a kernel update. Newest first.

## After v18, no contract change: server-side charges

- `paymentsService.chargeTestOrSaved({ reference, ... })` creates and
  confirms a Stripe PaymentIntent from the server (no checkout page), and
  `paymentsService.retrieveCharge` reads Stripe's own record of it
  (`docs/payments.md`, "Server-side charges"). `PAYMENTS_MODE=local`
  simulates it.
- One payment per `reference`: the new kernel table `server_charges`
  (migration `20261217T140000`, re-exported in `src/Data/KernelTables`, so a
  refresh delivers it) maps the app's reference to its PaymentIntent. A
  repeat, however late, returns that PaymentIntent instead of charging
  again; the Stripe Idempotency-Key is derived from the stored row.
- The answer's `outcome` is `succeeded`, `pending` (poll, never re-charge),
  `declined` or `canceled`.
- Production rules (no Stripe test methods; a saved method with its
  customer) apply unless the deploy is explicitly `DEPLOY_POSTURE=dev` with
  a Stripe test key. Unset posture or a live key is production.
- `StripeWrapper` gains optional `createPaymentIntent`,
  `retrievePaymentIntent` and `findPaymentIntentsByMetadata`, so a
  project's own fake keeps compiling.

## After v18, no contract change: rename the phone apps in one step; plain native builds are faster

- **Rename, don't replace**: `node scripts/rename-app.mjs "Run Club"` (what
  `spaceboy app rename` and `spaceboy start --app-name` run) sets the name
  under the icon, the bundle id / applicationId and the Xcode scheme of both
  starter apps in one step. Each platform keeps its identity in one file:
  `ios/Project.xcconfig` (`APP_DISPLAY_NAME`, new `APP_BUNDLE_ID`,
  `APP_SCHEME`; `project.pbxproj` derives every bundle id from
  `$(APP_BUNDLE_ID)`, unchanged values by default) and `android/gradle.properties`
  (`spaceboy.appName`, `spaceboy.displayName`, `spaceboy.applicationId`). The
  Development scheme file takes the new scheme name; the TestFlight lane reads
  it from `APP_SCHEME`. AGENTS.md says so and names both build commands.
- **`./gradlew assembleDebug` builds the development flavor only** (was all
  three: about 55 s instead of 95 s warm). The build finds the Android SDK at
  its default install when neither `ANDROID_HOME` nor `local.properties`
  names it.
- **Debug simulator builds compile for this Mac's architecture only**
  (`ARCHS[sdk=iphonesimulator*] = $(NATIVE_ARCH_ACTUAL)`), not arm64 and
  x86_64 (about 26 s instead of 38 s for a clean build).
- `scripts/native-starter.test.mjs` pins the shape (`npm run test:native-starter`).

## After v18, no contract change: development password sign-up needs no email

- `builtinAuthService.signUpWithPassword` on a deployed development
  environment (`DEPLOY_POSTURE=dev`) confirms any new address at once and
  returns a session; no confirmation email is sent. An unpublished app's
  sign-in mail reaches only organisation members, so testers with any other
  address were stranded at the confirmation link. Production is unchanged
  (link first). An existing address is still refused.

## v18: continuable jobs

- **Continuable jobs** (`docs/jobs.md`, "Continuable jobs"): long work
  (renders, photo batches) checkpoints and continues across function
  timeouts. Register it in `src/Services/Jobs/ContinuableJobs.ts` (a seed
  file: yours once added), start it with
  `jobsService.start(name, { key, state })`; a step returns `{ done: true }`
  or `{ continue: { checkpoint } }`. Runs are `job_runs` rows with a
  `run_key`, a `state` checkpoint, a lease and an `attempt` count (migration
  `20261217T130000__job_run_continuations.sql`); status gains `QUEUED`;
  the cron claim becomes a partial unique index.
- The `job_runs` table definition moves to the Jobs service surface
  (`Services/Jobs/JobRunsTable.ts`), so kernel updates to it arrive by
  refresh; `Data/Jobs/JobRun.ts` re-exports it.
- `JobRun` in GraphQL gains `runKey`, `attempt` and `leaseUntil`;
  `JobRunStatus` gains `QUEUED`.
- **Upgrade-only migration**: `20261217T130000__job_run_continuations.sql`
  is left out of the migrations manifest, so a refresh does not deliver it
  and a refresh-only project's drift check stays green. Until the upgrade,
  scheduled jobs and `jobRuns` work as before and `jobsService.start` with a
  key refuses with "Continuable jobs need `spaceboy kernel upgrade` (kernel
  v18)" (`docs/kernels.md`, "Upgrade-only migrations").
- **Rides the upgrade (app-owned)**: `timeoutSeconds: 540` on
  `jobs__request__api` in `src/index.ts` (was the 60 s default; a step's
  lease and deadline assume it), the migration above with the
  `Data/Jobs/JobRun.ts` re-export of the new model, and the tick response's
  `runKey`.

### Updating a project to v18

`spaceboy kernel refresh`, merge, then `spaceboy kernel upgrade` (`--plan`
first). An untouched project upgrades without conflicts. A project that
edited `src/index.ts` or `src/Data/Jobs/JobRun.ts` takes the kernel's
version of the jobs lines by hand.

## After v17, no contract change: a cheaper first read for agents

- **`builtinAuthService.createConfirmedTestUser({ email, password })`**:
  a new, confirmed password account and its session, for an app's own
  test-user endpoint. Development, the emulator and tests only; production
  refuses it.
- **`npm run e2e:web`** (`scripts/e2e-web.mjs`): a browser smoke of the
  deployed site as a test persona (pages, API calls, screenshots in
  `.e2e/`), extendable with a `--steps` file.
- AGENTS.md leads with signed-in API calls and test users, and says the
  starter's `ios/` and `android/` are the clients to extend. The pack map
  points to the generated `docs/pages-and-sections.md` instead of carrying
  its two tables (composed AGENTS.md about 6k characters, from 10.6k).
- Native theme codegen warns and skips when a shipped platform's starter
  directory is missing instead of failing `npm run check`.
- `ios/apollo-ios-cli` (11 MB) is no longer committed;
  `ios/graphql-check-cli.sh` downloads the pinned release and checks its
  SHA-256 on first use.

## After v17, no contract change: a refresh alone keeps pre-v14 projects building

- **`test/Mail/EmailSamples.ts` rides refreshes.** Before contract v14 it
  listed a sample for every template key by hand; the templates added since
  (`accessTokenCreated`, `passwordChanged`, `accountDeleted`) made a v13
  project fail its type check after `spaceboy kernel refresh`, until
  `kernel upgrade`. It is now a one-file refresh surface: a refresh replaces
  a copy the project never edited with the re-export of
  `Services/Mail/MailSamples.ts` (the platform recognises the kernel's
  earlier bytes from `test/Mail/.pristine-history.json`; until the platform
  reads that file, the copy is a refresh conflict for an agent). An edited
  copy is always a conflict: keep your template samples in
  `AppMailTemplates.ts` (`appMailSamples`) and make the file the re-export.
- `test:kernel-upgrade` now type-checks v13 projects (Tradedesk's and the
  first live kernel's) after a refresh alone, before any upgrade.

## v17: the app hears about bounces (signed mail events)

The platform already posted signed `mail.delivery` events to each
environment; with no function to receive them they were retried and
dead-lettered. Now the app records them and can react (`docs/mail.md`,
"The app hears about bounces").

- **New function** `mail__request__api` (`POST /events`, `memory: "256MiB"`)
  in `src/index.ts` (app-owned, so it arrives with the kernel upgrade),
  served by the kernel-owned `Services/Mail/MailEventsHttpApi.ts`;
  `CloudFunctions/Mail.ts` is a one-line re-export. Verifies the platform's
  signature under `MAIL_EVENTS_SECRET` (constant-time; five-minute window).
- **Migration** `mail_deliveries` and `mail_delivery_events`
  (`Services/Mail/MailDeliveryTable.ts`). Idempotent per event id; a state
  is replaced only by one further along; a second recipient's bounce adds
  its address. `mail.inbound` is answered 501 (kept undelivered).
- **New surface** `src/Data/KernelTables/` (with a `.pristine-manifest.json`):
  `MailDelivery.ts` re-exports the tables for the drift check, so a refresh
  delivers it with the migration and a refreshed project stays drift-green.
  Kernel-owned tables added later go there too.
- `mailService.status(idOrKey)` reads the recorded state first: a reported
  bounce or complaint answers without asking the gateway.
- **Seed** `Services/Mail/AppMailDeliveryHandlers.ts`: the app's handlers
  (empty; the example turns a bounce into "We couldn't reach that address").
  `onMailDelivery(handler)` and `mailProblemNotice(delivery)` are exported
  from `Services/Mail`.
- `firebase/functions/scripts/refresh-drift-check.sh` stages what a refresh
  really delivers under `src/Data/`: main's models plus this kernel's
  surfaces there.

### Updating a project to v17

`spaceboy kernel refresh`, merge, then `spaceboy kernel upgrade`. An
untouched project upgrades without conflicts. A project that edited
`src/index.ts` gets the one new export to merge by hand. A project that
wrote its own `mail__request__api` (as the platform's docs suggested) keeps
its own: drop the kernel's export and `CloudFunctions/Mail.ts` in the merge,
or move its handling into `AppMailDeliveryHandlers.ts` and take the kernel's.

## After v16, no contract change: `liveService.publishData` for games

- **`liveService.publishData(ref, data)`** sends server-computed data as is
  (a game tick, positions) on `publicField` topics and on `memberOnly`
  topics declared `{ data: true }` (a new option of
  `liveTopic.memberOnly`); any other topic throws. Data over 16 KB goes
  out as "changed". The registry test pins `memberOnly` topics declared
  with data beside the app-wide ones.
- `docs/live.md` gains "A real-time game: the recipe" (input endpoint, one
  long request per match with `timeoutSeconds: 300`, one snapshot per tick,
  the relay's publish and fan-out budgets, measured numbers);
  `docs/worker.md` points a minutes-long, on-demand loop there.
- Kernel-owned files only (`LiveService.ts`, `LiveTopicRules.ts`); a refresh
  delivers it. Nothing rides the upgrade.

## After v16, no contract change: `MEDIA` upload profile and streamed server writes

- **`MEDIA` admission profile** (`StorageConfig.ts`, migration
  `20261216T120000__add_media_upload_profile.sql`): images, audio and
  video up to 1 GiB. `createUpload(profile: MEDIA)` from the browser; the
  `UploadProfile` enum gains `MEDIA` in the GraphQL schema, the web and
  client codegen, and the iOS and Android schemas.
- **`storageService.writeFileStream`** files bytes from a file path or a
  `Readable` under any profile, streamed to the bucket (resumable) or local
  disk and held to the profile's cap as they arrive; **`readFileStream`**
  reads them back as a stream. `StorageWrapper` gains optional
  `uploadObjectStream` and `openObjectReadStream`.
- **Rides the upgrade (app-owned)**: `src/Data/Storage/Upload.ts` (MEDIA
  in the profile enum and check). A refresh alone delivers the service and
  the migration; until the upgrade, `MEDIA` is refused with
  `FAILED_PRECONDITION` naming `spaceboy kernel upgrade`, and the stream
  methods are optional on `StorageWrapper`, so a project's own test double
  still compiles (the service buffers through `uploadObject` and
  `downloadObject` without them). The migration is drift-neutral for a
  refresh-only project (the widened CHECK keeps its name); kernel CI pins
  that with `firebase/functions/scripts/refresh-drift-check.sh`, which runs
  the drift check against main's `src/Data/`.
- Local-mode `GET /file/<id>` streams from disk instead of reading the
  whole file. `docs/storage.md` documents the profiles and the streamed path.

## After v16, no contract change: `add endpoint --path` declares an API route

- **`spaceboy add endpoint <name> --path "/api/**"`** now writes the site
  route to `repobot.deploy.json` `apiRoutes` (was `documentRoutes`): the
  app's own site forwards every method (GET, HEAD, POST, PUT, PATCH,
  DELETE, OPTIONS) with the body, the `Authorization` header and cookies,
  so the web app and native apps call `https://<site>/api/...` instead of
  the raw function URL. A state-changing request that carries cookies must
  come from the app's own origin (403 otherwise); Bearer tokens work from
  anywhere. Re-running it on a project whose route an older `add endpoint`
  put in `documentRoutes` moves that route. Needs the platform's site
  router with API routes; an older router ignores `apiRoutes` (the static
  site answers).
- The generated handler's comment says how to read the caller's Bearer
  token (`principalService.principalFromAuthorizationHeader`).

## v16: native live clients (iPhone and Android)

The iOS and Android templates get the live client the web app has had since
v14 (`docs/live.md`, "In the iPhone and Android apps"): `LiveClient` (one
shared SSE stream, a new ticket on every reconnect, 401/429 handled,
`connected`/`reconnected` on every open, closed in the background), a
SwiftUI `.live(...)` modifier and a Compose `LiveEffect(...)`. No new
dependency: `URLSession.bytes` and OkHttp.

- **New refresh-managed surfaces**: `ios/App/Live/` and
  `android/app/src/main/kotlin/com/baseapp/android/live/`. They reference no
  app-owned or generated code, so a refresh compiles in any project; the
  client stays inert until the upgrade gives it a ticket provider.
- **Rides the upgrade (app-owned)**: the `LiveTicket` operation on both
  platforms, the iOS generated Apollo code and the composed schemas,
  `liveTicket(topics:)` on `GraphQLClientProtocol`/`GraphQLClient` and
  `GraphQLApi`/`GraphQLClient` (each with a default that returns nothing, so
  test doubles compile), the ticket provider in `Components.swift` and
  `AppComponents.kt`, the Xcode project's exclusion of the surface's
  manifest from the app bundle, and the native tests.
- **Backend**: `HttpLiveRelayWrapper` logs `publish_rate_limited`,
  `fanout_budget_exceeded` and `free_development_limit` refusals as errors
  (at most once a minute per code, with a count), and resends data over the
  relay's cap (8 KB on free development) as "changed".
- **Live security fixes** (same release): tickets carry the guest flag,
  ticket minting is limited, and a disconnect the relay refuses (429, 5xx)
  or cannot reach is retried once after a short backoff; a final failure is
  logged as an error (`docs/live.md`, "Streams close when access changes").
- **Live re-review fixes** (same release): the disconnect runs in the
  background with up to four attempts (sign-out no longer waits for the
  relay; a draining relay's 503 is retried onto the new revision); data
  over the free 8 KB cap goes out as "changed" without a doomed post once
  the relay has refused it, with a throttled warning; the web, iOS and
  Android clients wait the relay's `retry:` hint (1-10 s, plus jitter) on
  `reconnect`/`revoked` and refuse ticket URLs that are not https (http
  only to localhost); the native clients bound their SSE line buffers at
  256 KB and stop on local sign-out (`LiveClient.shared.stop()` in
  `AuthComponent.signOut`, app-owned: rides the upgrade); the `.live` and
  `LiveEffect` examples use a topic that carries rows.

### Updating a project to v16

`spaceboy kernel refresh`, merge, then `spaceboy kernel upgrade` (`--plan`
first). An untouched project upgrades without conflicts. A project that
edited `GraphQLClient.swift`, `GraphQLClientProtocol.swift`,
`Components.swift`, `GraphQLApi.kt`, `GraphQLClient.kt`,
`AppComponents.kt` or the Xcode project merges those by hand: the additions
are marked "Live". Then regenerate the clients' GraphQL code
(`npm run graphql:ios:prebuild`; Android generates at build time after
`npm run graphql:android:prebuild`).

## After v15, no contract change: scaffold commands, migration names, `check --fast`, a shorter AGENTS.md

- **Scaffold commands** (`scripts/scaffold/`, a new refresh-managed surface):
  `spaceboy add table|job|endpoint|env|migration` (or `npm run add -- ...`)
  edits the seams the starter expects (migration, Drizzle mirror, domain
  database, `TablePrefix.ts`; `JobsRegistry.ts` and `JOBS`; the lazy export
  in `src/index.ts` and `documentRoutes`; `env.manifest.json`), prints what
  changed and the next command, and is idempotent. The CLI runs the
  project's own copy, so a kernel refresh keeps the generators in step.
- **Migration names**: `npm run check` refuses a new file in
  `firebase/functions/migrations/` that is not
  `<YYYYMMDD>T<HHMMSS>__<snake_case_description>.sql`, with an example;
  shipped files only warn, and `npm run migrate` warns.
- **`npm run check -- --fast`** skips the `web/core`, `web/design-system`
  and `client/` typechecks and the wiring warnings; the backend typecheck is
  incremental in both modes.
- **AGENTS.md** leads with the scaffold commands and a one-page map (about
  11 KB, was 57 KB); the detail moved to `docs/invariants.md`,
  `docs/look-and-design.md`, `docs/hosted-workspace.md`,
  `docs/native-and-clients.md`, `docs/quality-gates.md` and
  `docs/agent-files.md`. AGENTS.md is app-owned: an existing project keeps
  its copy, and the CLI's `spaceboy add` works with either.

## After v15, no contract change: development GitHub/Google sign-in; provider tokens for app code

- **Development sign-in through the platform's broker** (`docs/auth.md`,
  "Development sign-in through the platform"): when the platform lists a
  provider in `AUTH_OAUTH_BROKER_PROVIDERS` (development environments
  without a client of their own; GitHub and Google), `/{provider}/start`
  goes to the platform's broker and the callback redeems a one-time
  `broker_code` there (`BuiltinAuth/OAuthBroker.ts`). The shared client
  secret never reaches the environment. A client of the environment's own
  always wins. Start requests carry a one-time `jti`; the redeem bearer
  carries `code_hash`; `AUTH_JWT_SECRET` must be at least 32 bytes.
- **Provider tokens**: migration
  `20261214T180000__create_auth_oauth_tokens.sql` (`auth_oauth_tokens`,
  encrypted). Kept only when the app declares `authScopes` for the provider;
  `getOAuthAccessToken(authSubject, provider)` (`BuiltinAuth/OAuthTokens.ts`)
  returns it to server code. Account deletion revokes them at the provider
  where possible, then deletes them.
- **Redirect targets**: `AUTH_REDIRECT_ALLOWLIST` (platform-composed). Loopback
  targets only in development and only registered ports/paths; native
  schemes only those registered. Before this, any localhost target and any
  non-script scheme was accepted.
- **Extra scopes**: `GITHUB_SIGNIN_SCOPES` and `GOOGLE_SIGNIN_SCOPES`
  (declared in `env.manifest.json`, composed by the platform from
  `repobot.deploy.json` `authScopes`) are requested on top of the sign-in
  scopes.

## v15: the background worker

A project can run continuous background work (`docs/worker.md`): tickers
every few seconds and consumers that drain queue tables, in one always-on
instance the platform sells as an add-on
(`spaceboy environments worker production --on`). Declare `WORKER` in
`repobot.deploy.json`.

- **New function** `worker__request__api` in `src/index.ts` (app-owned, so
  it arrives with `spaceboy kernel upgrade`), served by the kernel-owned
  `Services/Worker/WorkerHttpApi.ts`; `CloudFunctions/Worker.ts` is a
  one-line re-export. It runs its loop only when the platform sets
  `WORKER_MODE=always-on` (the add-on); otherwise it answers `/health` only.
- **Seed** `Services/Worker/WorkerTasks.ts`: the app's tasks (empty).
- **Migration** `worker_lease`: the lease that keeps one runner, timed by
  the database's clock (`now()`), each lease statement bounded by a 3 s
  statement timeout.
- **Checks.** The capability check knows `WORKER` (a task in
  `WorkerTasks.ts` needs it); the wiring check warns when a project declares
  `WORKER` without the export, or keeps its own `CloudFunctions/Worker.ts`.
- `env.manifest.json` declares `WORKER_MODE` (set by the platform only).

### Updating a project to v15

`spaceboy kernel refresh`, merge, then `spaceboy kernel upgrade`. An
untouched project upgrades without conflicts. A project that edited
`src/index.ts` gets the one new export to merge by hand.

## After v14, no contract change: account deletion; iPhone push per APNs gateway

- **Account deletion** (App Store guideline 5.1.1(v); `docs/auth.md`,
  "Deleting an account"): `deleteMyAccount` (declared in `Identity/User.gql`,
  resolved in `UserResolvers.ts`, so a refresh delivers it) and a Delete
  account card in web Settings (`DeleteAccountCard.tsx`, its own GraphQL
  document, no hook regeneration). It needs a sign-in on the same session
  within 10 minutes, ends every session first, deletes the person's kernel
  rows and their account when they were alone in it, revokes their Sign in
  with Apple token, and emails a confirmation (`accountDeleted`). It
  revokes the person's pending invitations before deleting anything, handles
  the starter's example domains (`StarterDomainsAccountDeletion.ts`), keeps
  uploads the team's records reference (moved to an owner, re-checked
  as still an owner just before) when the team continues, and deletes a user a
  concurrent sign-in got for the identity. A shared project's new owner is
  an editor (preferring the person's own team), never a viewer.
  QuickBooks/Xero connections are deleted, never handed over; a live
  Intuit grant is revoked first (`IntuitWrapper.revokeToken`, new: a
  project's own IntuitWrapper implementation must add it).
- **Seed file** `Services/Identity/AccountDeletionSeed.ts`: the app deletes
  its own domains' rows there and returns `keepUploadIds`. A refresh adds
  it (a TODO, returning nothing to keep); the app owns it afterwards.
- **Apple tokens**: migration `20261214T120000__create_auth_apple_tokens.sql`
  (`auth_apple_tokens`, encrypted). Sign in with Apple keeps Apple's refresh
  token so deletion can revoke it; `/apple/native` accepts an optional
  `authorization_code`, kept only when the id_token Apple returns for it
  names the same person.
- **A session JWT whose session is gone** (signed out, revoked, deleted) no
  longer provisions a user on first sight (`PrincipalService`).
- **Push**: `RegisterPushDeviceInput.apnsEnvironment` (`SANDBOX` /
  `PRODUCTION`) routes each iPhone's pushes to the matching APNs gateway, so
  debug builds run from Xcode receive them (`docs/push.md`).
  `PushWrapper.sendNativePush` takes an optional fourth argument and may
  return `WRONG_TOPIC`: APNs `DeviceTokenNotForTopic` (a wrong bundle ID) no
  longer deletes the device registration; it is logged
  (`push.apns_wrong_topic`).

### Receiving it in a project

`spaceboy kernel refresh` brings the backend, the web card and the
migration. Then: `npm run migrate`, `npm run codegen`, and
`UPDATE_EMAIL_SNAPSHOTS=1 npm test` once to add the `accountDeleted`
snapshot under `test/Mail/snapshots/`. Fill in
`AccountDeletionSeed.ts` for your own tables. The iOS and Android apps are
not refreshed: copy the Delete account card (`SettingsView`), the
`DeleteMyAccount` operation and, on iOS, the `authorization_code` in
`BuiltinAuthClient.signInWithApple` and `apnsEnvironment` in
`PushComponent` from the starter, then regenerate the GraphQL code.

## v14: what live updates need rides `kernel upgrade`; ended sessions get no live tickets

Live updates (below) and the password and access-token changes before them
need edits to files a kernel refresh never replaces. A refreshed project
compiled, but browser pages got only native live tickets, the password card
called routes its old auth API lacked, and a project made between #45 and #51
failed its type check on the email samples. v14 makes those edits part of
`spaceboy kernel upgrade`, and moves the files that will keep changing into
kernel-owned places so later changes ride refreshes:

- **Auth API.** The built-in auth HTTP API moves to
  `Services/Identity/BuiltinAuth/AuthHttpApi.ts`; `CloudFunctions/Auth.ts`
  is a one-line re-export.
- **GraphQL request.** `GraphqlRequestContext` keeps an allow-list of the
  request's headers (`context.request.headers`: `origin`, `user-agent`,
  `accept-language`, `x-forwarded-for`; never credentials or `x-spaceboy-*`,
  `RequestClient.ts` `GRAPHQL_CONTEXT_HEADERS`); `GraphqlServer.ts` passes
  `{ headers: req.headers }`. `liveTicket` reads the page origin from there
  (or `requestOrigin`). Kernel resolvers read later request facts there too.
- **Email samples.** The samples for every template move to
  `Services/Mail/MailSamples.ts`; `test/Mail/EmailSamples.ts` re-exports
  them, so a new kernel template brings its sample in the same refresh.
- **Capability check.** The rules, signals and kernel-exempt paths move to
  `scripts/capabilities/` (a new refresh-managed surface);
  `scripts/verify-capability-declarations.mjs` re-exports it. It knows `LIVE`.
- **Sign-out ends live updates.** `liveTicket` refuses a session that was
  signed out or revoked, and a session token without a `sid`, with
  `UNAUTHENTICATED` (one lookup in `auth_sessions` per ticket). Before, the
  relay closed the streams but a copy of the still-valid access token got a
  new ticket a second later. Personal access tokens and platform test
  sessions are not affected. The web client refreshes the session once and
  retries before signing the page out (`liveTicketWithSessionRetry` in
  `@base/core`), so a merely stale access token never signs anyone out.

No surface path changed; the version moves so `spaceboy kernel status` says
"upgrade" rather than "refresh".

### Updating a project to v14

First `spaceboy kernel refresh` to the current kernel and merge it, then
run `spaceboy kernel upgrade` (`--plan` first to see each file). Files the
project never edited take the kernel's bytes. A seed file
(`scripts/kernel-seed-files.json`, for example `Services/Live/LiveTopics.ts`)
that a refresh added and you then edited conflicts (both sides added it):
keep yours (`git checkout --ours <file>`, then `git add` it). Otherwise, for an untouched v12 or v13
project that brings, among others: `GraphqlServer.ts`,
`GraphqlAuthorization.ts`, `CloudFunctions/Auth.ts`,
`CloudFunctions/Analytics.ts`, `Utils/Env.ts`, `env.manifest.json` (`LIVE_*`,
`SERVING_CLIENT_IP_KEY`), `scripts/verify-capability-declarations.mjs`,
`scripts/lib/stack-class.mjs` and `test/Mail/EmailSamples.ts`
(`npm run test:kernel-upgrade` runs this with real `git merge` on a v12
project and on Tradedesk's path: a v13 project refreshed to the first live
kernel, with its own live topics, then refreshed and upgraded; both build,
pass the capability check, render every email and get browser-bound live
tickets). `npm run check` then warns (`scripts/capabilities/kernel-wiring.mjs`)
about any of the three files below that you kept in an old shape. Then:

- If you edited `GraphqlServer.ts`, keep your edits and pass
  `{ headers: req.headers }` as the second argument of
  `new GraphqlRequestContext(...)`.
- If you edited `CloudFunctions/Auth.ts`, move your routes into your own
  module and make `Auth.ts` re-export the kernel's `AuthHttpApi.ts`.
- If you edited `test/Mail/EmailSamples.ts`, move your samples to
  `appMailSamples` in `AppMailTemplates.ts` and make it a re-export.
- Run `npm run migrate` (sessions and access tokens), `npm run codegen` and
  `npm run check`.

## After v13, no contract change: visitor IP through the Spaceboy site router

- Requests that reach the functions through the Spaceboy site router (API
  domains, document routes, sign-in links) arrive from the router's own
  address. The router now also sends the visitor's IP as
  `x-spaceboy-client-ip`, signed with a per-environment key the platform
  injects at deploy as `SERVING_CLIENT_IP_KEY`.
- `trustedClientIp` (`Services/Identity/RequestClient.ts`) uses that IP when
  its signature verifies, and otherwise reads `X-Forwarded-For` as before.
  New export: `routerClientIp`. Each outcome is logged once per instance,
  with no IP or key: `client_ip.router_signature_verified`,
  `client_ip.router_signature_invalid` (the key does not match the
  router's) and `client_ip.router_key_missing` (the router signs, but this
  environment has no key yet).
- `CloudFunctions/Analytics.ts` hashes `trustedClientIp` instead of the
  first `X-Forwarded-For` entry, which any caller could set, so routed
  beacons count real visitors and direct callers cannot pose as many.

### Receiving it in a project

- `CloudFunctions/Analytics.ts` is app-owned: copy the kernel's
  `clientIpFor` (one line, `trustedClientIp`) and its import.
- Optional: add `SERVING_CLIENT_IP_KEY: z.string().optional()` to your
  `Utils/Env.ts`. Nothing to set: the platform composes it.

## After v13, no contract change: live updates (LIVE)

- New live kernel (`docs/live.md`): pages follow declared topics through the
  platform's live relay instead of polling. Off and inert unless the
  platform stages `LIVE_URL`, `LIVE_PUBLISH_KEY` and `LIVE_TICKET_KEY`
  (projects that declare `LIVE`); without them nothing changes.
- Topics are declared in `Services/Live/LiveTopics.ts`, a seed file (the app
  owns it; refreshes never touch it), with the seven access rules of the
  GraphQL gate (`liveTopic.publicField`, `workspaceShared`, `ownData`,
  `accountData`, `memberOnly`, `stateless`, `operatorOnly`). Topic names are
  built on the server from the verified caller.
- `liveTicket(input: { topics })` (a mutation; `null` while live updates are
  off) checks each topic for the caller and signs one single-use ticket,
  bound to the request's `Origin` (none only for a signed-in native app).
  Its gate rule is `stateless({ guests: true })`; the per-topic rules do the
  work.
- `liveService.publish` (a "changed" signal) and `liveService.publishQuery`
  for use after a write commits. Rows go out only on app-wide topics, run as
  a neutral caller (never the publisher) with app-wide root fields and no
  arguments, or on the caller's own `ownData` topic without operator-only
  fields; everything else sends "changed".
- `memberOnly` checks admit only by returning exactly `true`.
- Operator topics are named after a hash of `OPERATOR_EMAILS`, so changing
  operators or `WORKSPACE_SHARED_ACCESS` stops old streams' events.
- Sign-out, session and personal access token revocation, team joins,
  leaves, removals and role changes, and project membership changes close
  the user's live streams.
- `GraphqlRequestContext` gains `requestOrigin` (the `Origin` header).
- `verify-capability-declarations` knows `LIVE` (`liveService.publish…`).

- Web: `useLive(topics, { onChanged, onRows })` (`web/app/src/Live/`, a new
  refresh-managed surface) over a framework-free `createLiveClient` in
  `@base/core`: one shared stream per page, tickets, jittered reconnects,
  pause while the tab is hidden, refetch on (re)connect, inert while live is
  off. Default reaction to "changed": refetch active Apollo queries.

### Receiving it in a project

- `GraphqlServer.ts` is not refreshed: run `spaceboy kernel upgrade` (v14).
  Until then `liveTicket` issues native tickets only, which no web page can
  open.

## After v13, no contract change: iPad, Mac and Vision Pro

- iPad: `NavigationShellView` adapts by size class (`ShellLayout`). Regular
  width (iPad, Mac, Vision Pro) renders a persistent `NavigationSplitView`
  sidebar from the same nav sections; compact width keeps the phone drawer.
  The shell now owns its `NavigationStack`, so `RootView` no longer wraps
  the signed-in shell in one. The sign-in card caps at 480 pt.
- Mac: the `AppIOS` target supports Mac Catalyst ("Optimize for Mac",
  device family `1,2,6`), same bundle id, Mac-only entitlements in
  `ios/App/AppMac.entitlements` (sandbox, network client, camera,
  microphone). Menus from `ShellCommands`: Settings… (⌘,), File > Sign Out,
  Go (⌘1–⌘9), View > Show Sidebar; minimum window 900×600.
  `npm run check:ios` also builds the Catalyst destination
  (`npm run build:ios:mac`).
- Vision Pro: the iPad app is allowed to run as "Designed for iPad"
  (`SUPPORTS_XR_DESIGNED_FOR_IPHONE_IPAD = YES`). No native visionOS target.
- Guards: `DeviceSupport` (`isMac`, `supportsArCamera`, `supportsLiDAR`,
  `supportsHaptics`); `ArCameraView` renders `CameraUnavailableView`
  without an ARKit camera (Mac, Vision Pro, simulator).
- Keyboard: ⇧⌘N New Project, ⌘R refresh projects, Return submits the
  create sheet.
- Fix: `-SpaceboyTestSession` (`npm run ios:signin`) is read from the process
  arguments; UserDefaults dropped the JSON value, so the injected session was
  never stored. `ios:signin --mac-app <path>` signs in a Catalyst build.

### Receiving it in a project

- A project that edited `RootView.swift`'s kernel flow keeps its own
  `NavigationStack` around the shell: remove it, or the iPad sidebar nests
  inside a stack. Screens that push with `NavigationLink` keep working;
  the shell's stack hosts them in both layouts.
- Apps with their own camera views should check `DeviceSupport.supportsArCamera`
  (or embed `ArCameraView`, which already does).

## After v13, no contract change: the web app is installable

- `/manifest.webmanifest` (served in dev, emitted by the build) and a
  `theme-color` meta make the web app installable on desktop and phones. Name
  from `marketing.siteName` / `VITE_APP_NAME`, colour from
  `repobot.theme.json` `brand.primary`, `start_url` and `scope` `/`.
- New `web/app/public/icon-192.png` and `icon-512.png`, written by
  `npm run brand:generate` (and `--neutral`) with the favicons; re-run it to
  refresh them after a rebrand. No fetch-caching service worker was added.

## After v13, no contract change: a session alone cannot set the password

- `POST /password` now needs more than a session, so a stolen session
  cannot be turned into a lasting credential:
    - Changing an existing password needs the current one (`current_password`).
      Wrong guesses count toward the password sign-in lockout.
    - A password reset by email still works without it: the session the reset
      issued may write the password once within 10 minutes.
    - Setting a first password (email-code or provider accounts) needs the
      caller's own session to have signed in within the last 10 minutes.
    - Recency is per session: `auth_sessions` (migration
      `20261213T120000__create_auth_sessions.sql`, table in
      `Services/Identity/AuthSessionTable.ts`) records each sign-in once it
      completes (after two-factor). Access-token step-up uses the same rule,
      so a JWT without a `sid` must sign in again for a long-lived token.
    - Every successful write signs out every other session, keeps the
      caller's, revokes personal access tokens and emails the owner
      (`passwordChanged`).
    - A signed-out or revoked session never counts as recent, even inside
      its 10 minutes. The hourly `purge-expired-auth-email-codes` job
      (`purgeExpiredEmailCodes`) also deletes `auth_sessions` rows untouched
      for longer than a refresh token lives (60 days).
    - Refusals are `PasswordChangeRefusedError` with a `reason` the app acts on
      (`docs/auth.md`, "Sign-in methods are enforced on the server").
- New `GET /password/status` (`{ has_password, recent_sign_in }`).
- Web client: `updatePassword(newPassword, currentPassword?)`,
  `fetchPasswordStatus()`, and `AuthRequestError` (with `status`, `code` and
  `reason`) for refused auth API calls.
- Settings: the password card asks for the current password, and asks an
  email-only account to verify by emailed code when its sign-in is over 10
  minutes old.
- iOS and Android only call `/password` at the end of a reset by email, which
  keeps working unchanged.

### Receiving it in a project

- The refresh delivers the migration, `BuiltinAuthService.ts`,
  `AuthSessionTable.ts`, the `passwordChanged` email, the web client and the
  Settings card. Run `npm run migrate`. The rules apply at once, whatever
  your routes do.
- `firebase/functions/src/CloudFunctions/Auth.ts` is app-owned and must be
  updated by hand. Until it is, the old route passes no session, so the
  service falls back to account-wide rules: a reset by email works from any
  session, a first password needs the account's last sign-in within 10
  minutes, and a write signs out every session, the caller's included.
  Password owners cannot change their password from Settings (the old route
  drops `current_password`); they can reset by email. Copy three things from
  the kernel's `Auth.ts`:
    - the `POST /password` route, which forwards `current_password` and the
      caller's `sessionId`;
    - the `GET /password/status` route (also passes `sessionId`);
    - the `reason` line in `asyncRoute`, and the `PasswordChangeRefusedError`
      import.
- An app with its own password form: pass the current password as the
  second argument of `authClient.updatePassword`, and handle
  `AuthRequestError.reason`.
- Add `passwordChanged` sample variables to your `test/Mail/EmailSamples.ts`
  (copy from the kernel's). For `npm run drift-check`, copy
  `firebase/functions/src/Data/Identity/AuthSession.ts` (a one-line
  re-export).

## After v13, no contract change: access tokens record their session and where they are used

- Refresh-token reuse detection revokes only the personal access tokens
  created from the replayed session (plus tokens created before sessions
  were recorded), not every token of the user. All sessions are still
  signed out. Revoke-everything events (account-takeover protection, a
  password change) still revoke every token. The session is the refresh
  token's family: new refresh tokens read `<session-uuid>.<random>` and the
  session JWT carries it as `sid`. Clients treat refresh tokens as opaque,
  so nothing changes for them; old refresh tokens keep working and start a
  session on their next refresh.
- Token use records the caller's IP and User-Agent (cut to 256 characters)
  on the throttled USED audit row, in the log line, and as
  `lastUsedIp` / `lastUsedUserAgent` on the token, shown in Settings →
  Access tokens. The IP comes from `Services/Identity/RequestClient.ts`: the
  rightmost `X-Forwarded-For` entry, or one further left per
  `TRUSTED_PROXY_HOPS` (new optional setting, default 0). Leave this at 0 on Spaceboy-hosted environments. Do not raise it unless the function's direct URL is closed to the public; otherwise callers can spoof the recorded IP.
- Migration `20261212T120000__access_token_session_and_client.sql` adds
  `auth_access_tokens.minted_session_id`, `last_used_ip`,
  `last_used_user_agent` and `auth_access_token_events.ip`, `user_agent`.

### Receiving it in a project

- The refresh delivers the migration, the services, the resolver, the
  schema and the Settings card. They compile against a project's older
  `Data/`, `Utils/` and `GraphqlServer.ts`. Register nothing.
- To record IP and User-Agent, pass the caller in your
  `src/Graphql/GraphqlServer.ts`: in `buildGraphqlExpressApp`, add
  `client: requestClientFor(req)` (from `Services/Identity/RequestClient.js`)
  to the options of `principalFromAuthorizationHeader`. Until then, uses are
  recorded without them. `src/CloudFunctions/Documents.ts` takes the same
  option.
- Optional: add `TRUSTED_PROXY_HOPS: z.string().optional()` to your
  `src/Utils/Env.ts`. Unset means 0.

## After v13, no contract change: personal access tokens and the typed client

- Personal access tokens (`docs/clients.md`) for scripts, CLIs, bots and
  desktop tools: `auth_access_tokens` and `auth_access_token_events`
  (migration `20261211T120000__create_access_tokens.sql`),
  `AccessTokenService` and `AccessTokenTable.ts`, the `AccessToken.gql` root
  fields (`accessTokens`, `createAccessToken`, `revokeAccessToken`) and an
  Access tokens card in Settings. A token runs as its user, so every access
  rule applies unchanged; read-only tokens are refused on mutations; the
  operator role needs an operator-minted `operator: true` token. Tokens are
  independent of the refresh-token family, so using one never triggers the
  sign-out-everywhere rule, and they are revoked with the user's sessions
  when that rule fires and when the password changes. Every new token emails
  its owner (`accessTokenCreated`); read-write or longer-than-30-day tokens
  need a sign-in in the last 10 minutes; test persona tokens last at most 7
  days (1 for operators). The gate and `context.actor()` also refuse operator
  powers to a non-operator token, whatever `OperatorService` says.
- `client/`: a typed TypeScript client generated from the same SDL
  (`npm run codegen`), with `npm run client:build` and `npm run client:pack`.
- AGENTS.md: "Scripts, bots and desktop tools (access tokens)".

### Receiving it in a project

- The refresh delivers the migration, the service, the resolvers,
  `AccessToken.gql` and the Settings card. They compile against a project's
  older `Data/`, `GraphqlServer.ts` and generated hooks. Register nothing.
- Read-only tokens need the gate: until your `src/Graphql/GraphqlServer.ts`
  has the two edits below, read-only tokens are refused outright (HTTP 403)
  and read-write tokens work. In `authorizeExecution`, call
  `assertAccessTokenAllowsOperation(requestContext.contextValue.principal, operationType)`
  (from `Services/Identity/AccessTokenService.js`) right after
  `rootOperationType(...)`, and pass `{ readOnlyEnforced: true }` as the
  second argument of `principalFromAuthorizationHeader` in
  `buildGraphqlExpressApp`.
- The `operatorOnly` refusal for non-operator tokens also lives in
  `GraphqlAuthorization.ts` and `GraphqlServer.ts` (app-owned): copy the
  `credentialMayActAsOperator` lines if you want it there too; the delivered
  `OperatorService.ts` enforces it either way.
- Add `accessTokenCreated` sample variables to your `test/Mail/EmailSamples.ts`
  (copy from the kernel's) so the email design test and `render-emails` cover
  the new notice.
- For `npm run drift-check`, copy `firebase/functions/src/Data/Identity/AccessToken.ts`
  (a one-line re-export). For the typed client, copy `client/` and the
  `scripts/codegen.sh` and `scripts/check-fast.sh` lines that build it, then
  `npm run codegen`.

## After v13, no contract change: accounts as teams, date fields, `npm run check`

- Shared data: the account is the team. `users.account_role` (`OWNER` |
  `MEMBER`) and `account_invitations` (migration
  `20261209T120000__add_account_teams.sql`); `TeamService` and the
  `Team.gql` root fields (`accountMembers`, `accountInvitations`,
  `accountInvitationPreview`, `inviteToAccount`, `acceptAccountInvitation`,
  `revokeAccountInvitation`, `removeAccountMember`, `setAccountMemberRole`,
  `renameAccount`, `leaveAccount`); a Team page (`/team`, linked from
  Settings) that also accepts `/team?invitation=<token>` links; the invitation email; the
  `accountData()` rule and the scoping helper
  `Services/Identity/AccountScope.ts`; test personas with
  `teammate-of:<persona>` join that persona's account. Invitations always
  join as `MEMBER`, work only while their sender is still an owner, and are
  limited to 20 per inviter, 40 per account and 3 per mailbox (plus-address
  variants count together) a day; the address must be one plain address,
  checked like sign-in. Accepting moves the
  person out of their old account and needs `leaveCurrentAccount: true`.
  Rules: `docs/authorization.md`, "Shared data"; recipe:
  `docs/adding-a-domain.md`, "Shared data".
- `workspaceShared` is marked APP-WIDE in code and docs: every signed-in
  user of the app sees those rows. The Entry, Songs, Cfo and QuickBooks
  examples stay app-wide (one demo workbook, one catalog, one practice, one
  connection); team data follows the recipe.
- Forms: `Instant` fields in `*Fields` inputs render as date-time pickers;
  `SchemaFormFieldOverride.property` accepts `format`, `minimum`,
  `maxLength` and the other JSON Schema keywords in `docs/forms.md`.
- `ConnectionInput.sort: []` lists newest first (it was id order).
- `npm run check`: codegen plus backend and web typecheck in seconds;
  AGENTS.md asks for it before every push.

### Receiving it in a project

- The refresh delivers the migration, `TeamService`,
  `AccountInvitationTable.ts`, `AccountScope.ts`, the resolvers and
  `Team.gql`. They compile against a project's older `Data/`,
  `GraphqlAuthorization.ts`, generated hooks, `test/Mail/EmailSamples.ts`
  and `firebase/functions/scripts/render-emails.ts` (`npm run test:kernel-upgrade` checks
  this). Register nothing.
- Existing users: the migration makes the earliest-created user of each
  account its `OWNER` and everyone else in it a `MEMBER`. An account with
  one user (every sign-up) gets that user as `OWNER`. If an operator put
  several people into one account, check who should own it and promote them
  on the Team page.
- The Team page is app code (not delivered): copy `web/app/src/Team/`,
  `web/app/src/Graphql/Operations/Gql/Team.ts` and the `team` route
  (`Config/Router.ts`, `App.tsx`), then `npm run codegen`. Settings links
  to it once the route exists; invitation emails link to `/team`.
- Two edits so `npm run drift-check` sees the new table and column: copy
  `firebase/functions/src/Data/Identity/AccountInvitation.ts` (a one-line
  re-export), and in your `Data/Identity/User.ts` add
  `export const allAccountRoles = ["OWNER", "MEMBER"] as const`, the column
  `accountRole: text("account_role", { enum: allAccountRoles }).notNull().default("OWNER"),`
  and the constraint
  ``check("users_account_role_check", sql`${table.accountRole} IN ('OWNER', 'MEMBER')`),``.
  Until then drift-check reports them; nothing else breaks.
- To use the recipe's `accountData()` rule, copy it (and `"account"` in
  `RootFieldScope`) from the kernel's `src/Graphql/GraphqlAuthorization.ts`;
  `AccountScope.ts` arrives with the refresh.
- Add `"check": "bash scripts/check-fast.sh"` to the root `package.json`
  if your copy does not have it.

## After v13, no contract change: test pool no longer closes its idle client

`CommonPool` now sets `idleTimeoutMillis: 0` when `NODE_ENV === "test"`
(deployed functions keep pg's 10 s default). The mocha harness runs the whole
suite on one pooled client; a long run of database-free suites (email design,
hardening, look) let pg close it, and every later database test failed with
"Client was closed and is not queryable". Also adds `npm run test:file --
<path>` to run one backend test file: `npx mocha <file>` appends to
`.mocharc.yml`'s spec list and runs the whole suite.

### Receiving it in a project

- Nothing to do. A per-suite keep-alive workaround can be deleted.

## After v13, no contract change: checkout `locale` and `lineItems`

Adds optional `locale` to `createCheckoutSession` and
`createSubscriptionCheckoutSession` (checked against Stripe Checkout's locale
list, sent as `locale`), and optional `lineItems` to `createCheckoutSession`
(at most 10 lines that must add up to the product's price; sent as Stripe
line items instead of the single product line). Sessions, the `purchases`
ledger, receipts, idempotency and webhook handling are unchanged. The local
sandbox validates both and ignores them. `CreateStripeCheckoutSessionRequest`
gains optional `locale` and `lineItems`.

### Receiving it in a project

- Nothing breaks: both fields are optional and a project's own
  `FakeStripeWrapper` keeps compiling.
- Pass `buyerEmail` (already available), `locale` and `lineItems` where the
  app knows them, so the hosted page asks the buyer for less.

## After v13, no contract change: payments `buyerEmail` and `expireCheckout`

Adds an optional `buyerEmail` to `createCheckoutSession` and
`createSubscriptionCheckoutSession` (validated, sent to Stripe as
`customer_email`; unchanged when absent), and
`paymentsService.expireCheckout(sessionId)` returning `EXPIRED`,
`ALREADY_EXPIRED` or `PAID`. `StripeWrapper.expireCheckoutSession` is
optional on the interface, so no surface needs a contract bump.

### Receiving it in a project

- Nothing breaks: a project's own `FakeStripeWrapper` (under `test/`, never
  refreshed) keeps compiling without the new method.
- To use `expireCheckout` under test, add `expireCheckoutSession` to your
  fake (see `test/Utils/Helpers/FakeStripeWrapper.ts`); without it the call
  throws `FAILED_PRECONDITION`.
- Replace direct Stripe expire calls with `expireCheckout`; use a new
  idempotency key for any replacement checkout and never open one on `PAID`.

## After v13, no contract change: CI runs the checks that fit the project

Changes only project tooling: CI, test scripts, the docs check, the SEO
generator, the pre-commit hook. No runtime surface changed, so
`kernel-contract.json` stays at v13 (the version guard covers only
`surfacePaths`). Two products were refused production by checks of starter
code they no longer had. Wishreel (full stack, own brand) failed on the
neutral-favicon test, `starter-defaults.json` freshness, the D8 fixture,
frozen seed bytes and the untouched-starter design test, and its runner had
no `ffprobe`. Santa Pickleball (client-only, own build script) failed the
backend job, the starter-app design and performance checks, and the docs
check, and `prebuild.sh` overwrote its `robots.txt`/`sitemap.xml`.

- `scripts/lib/kernel-only.mjs` gives one answer to "what kind of project
  is this" (kernel or derived, `clientOnly`, custom web app), plus
  `checkPlan`, `nextSteps` and `npm run project:shape`.
  `docs/project-checks.md` has the table.
- `ci.yml`: a new "Project shape" job publishes those facts. The backend job
  skips when `clientOnly`. The untouched-starter design test runs only in
  the kernel. The performance budget runs only when `web/app` is a Vite
  app. The workflow installs the packages listed in
  `.github/ci-apt-packages.txt` (new) and runs `npm run ci:project` when the
  project defines it. The docs job checks out full history.
- Tests of kernel-only files pass as "not applicable" in derived projects.
  This is the shape Wishreel proved: neutral favicons, `starter-defaults`
  freshness, frozen seed bytes, and the untouched-starter design. The D8
  fixture now compares against a freshly rendered neutral icon.
- In a derived project, `check-doc-paths.mjs` reports a starter file the
  project deleted as a note, not a failure.
- `generate-seo-files.mjs` no longer overwrites a `robots.txt` or
  `sitemap.xml` that lacks its "Generated by" marker.
- The pre-commit hook uses the project's installed prettier. When none is
  installed, it commits without formatting instead of running `npx`.

### Receiving it in a project

It arrives with the project's next kernel upgrade (`spaceboy kernel
upgrade`, a three-way merge). A project that patched its own copies of
these files (Wishreel, Santa Pickleball) gets merge conflicts in them.
Take the kernel's version, then move any project-specific CI step into a
root `ci:project` script and any apt package into
`.github/ci-apt-packages.txt` (new). The kernel's change only skips starter
checks. It does not change runtime behaviour, so there is nothing to
re-test beyond CI.

## v13: kernel train 1 (lazy functions, stale-chunk reload, CSS diet, neutral defaults, test sessions)

Five changes landed together (kernel PRs #13, #14, #10, #9, #11):

- **Lazy functions (#13).** Each function export in `src/index.ts` loads
  only the module graph it serves (`CloudFunctions/Lazy.ts`; every lazy
  function carries `__repobotLoadHandler` for the platform's load check).
  Optional warm-up on the jobs tick: `JOBS_WARMUP_HOURS` (UTC hours, off by
  default; `docs/jobs.md`, "Warm-up"), region from `GCP_REGION`.
- **Stale-chunk reload (#14).** A tab open across a deploy reloads once onto
  the new build when a lazy chunk is gone (at most once a minute per path,
  never over typed input), else shows "A new version is available". The
  runtime is in the design system (`runtime/staleChunk.ts`,
  `StaleChunkBoundary`); `main.tsx` installs it. `firebase.json` answers a
  missing `/assets/*` with 404 and serves `index.html` with `no-cache`.
- **CSS diet (#10).** The design system declares `sideEffects`, so unused
  modules drop out with their CSS; marketing preset classes are painted on
  demand; `index.html` links no Google Fonts: a page asks for its
  Google-hosted faces with `ensureGoogleFonts` (direction surfaces do it
  for the direction's fonts). New gate `scripts/verify-perf-budget.mjs`
  with `perf-budget.json` (in `check:web`, `check:all` and CI;
  `docs/performance.md`). `firebase.json` also sets `Referrer-Policy` and
  `X-Content-Type-Options`.
- **Neutral starter defaults (#9).** New projects start with a neutral
  placeholder (an off-white square on a near-black tile) instead of
  Spaceboy marks: favicons, iOS and Android icons, and a neutral first page
  (`View/Blank`). The placeholder is the brand kit's `NEUTRAL_BRAND`
  (`scripts/brand/brand-kit.mjs`); `npm run brand:generate -- --neutral`
  writes it, and a project's own `brand:generate` replaces it as before.
- **Test sessions (#11).** The deploying agent signs in to its own
  DEVELOPMENT app as a declared test persona (`spaceboy.verify.json`,
  `spaceboy app verify`, `spaceboy app signin --persona`). Accepted only
  when the platform-set `DEPLOY_POSTURE` is `dev`; production refuses them
  whatever else the token says. Reserved addresses (`*.spaceboy.test`,
  `*.repobot.test`) are refused on every real sign-in path and never get
  mail. Persona users are marked (`users.is_test_persona`, migration
  `20261202T120000__add_user_is_test_persona.sql`), left out of user lists
  unless `includeTestPersonas`, and `resetTestPersona` lets a test session
  delete itself. New seed file `Services/Identity/TestPersonaSeed.ts`
  (app-owned: what a persona's roles mean). `docs/auth.md`, "Test
  sessions".

Surface change: `web/app/index.html` (the Google Fonts links are gone).

### Updating a project to v13

The kernel refresh brings the design system, services, resolvers, SDL,
migration and the persona seed; the project builds unchanged
(`npm run test:kernel-upgrade` refreshes real v11 and v12 projects and
type-checks them). A project's own favicons, app icons, `public/brand/`
files and edited first page are never replaced. Then:

- Run `npm run codegen` and `npm run migrate` (new SDL fields and the
  `is_test_persona` column).
- Test sessions: add a `spaceboy.verify.json` (copy the kernel's) and give
  persona roles meaning in `TestPersonaSeed.ts`. Optional: add
  `isTestPersona` to `Data/Identity/User.ts` (copy the kernel's line) so the
  `User.isTestPersona` field reports true; personas are kept out of user
  lists either way.
- Lazy functions: `src/index.ts`, `CloudFunctions/*` and
  `ConfigurePubSub.ts` are app-owned and not refreshed. Old-style
  `export { x } from "./CloudFunctions/X.js"` entries keep working (eagerly).
  To adopt, copy the kernel's `src/index.ts` layout (one `export const` per
  function with a literal `import()`) and `CloudFunctions/Lazy.ts`.
- Stale-chunk reload: in `web/app/src/main.tsx` call
  `installStaleChunkHandler()` and wrap the app (inside `ErrorBoundary`)
  in `<StaleChunkBoundary>`, both from `@ui`. A
  self-hosted Firebase copy also takes the kernel's `firebase.json`
  `rewrites` and `headers`.
- CSS diet: the design-system half arrives by itself. To stop
  render-blocking font requests, delete the `fonts.googleapis.com`
  `<link>`s from `web/app/index.html` and call `ensureGoogleFonts([...])`
  in the pages that set a Google-hosted family. The budget gate
  (`scripts/verify-perf-budget.mjs`, `perf-budget.json`) is kernel CI; copy
  it to hold a project to the same budget.

## v12: the chosen direction reaches every starter surface

`repobot.theme.json` gains two optional blocks, `direction` (ground,
surface, ink, inkMuted, accent, accentInk, displayFont, bodyFont, outline,
outlineColor, shadow, radius) and `surfaces.auth|console|checkout|email`
(per-surface overrides; `surfaces.console.palette: "calm" | "direction"`).
`design:choose`/`design:adopt` write `direction`; the sign-in screens, the
console kit, the checkout journey pages and the email layout read it
(`docs/design-system.md`, "Direction tokens"). Also:

- Sign-in: `repobot.project.json` `auth.copy` (title/subtitle per view,
  `panel`), `data-auth-*` hooks; `LoginPage` is kernel-owned.
- Console kit: hooks for Timeline, Status, Facts, StatTiles, Card, the rail
  brand and the top bar (`docs/design/reference.md`).
- Checkout: copy from the session's product and the project name (no
  sample-shop sentences), `returnPath` on checkout sessions (migration
  `20261201T090000__add_checkout_return_path.sql`), `data-checkout-*` hooks.
- Email: `email.ground|card|ink|buttonText|cardBorder|cardBorderWidth|cardRadius|buttonRadius`;
  app templates in `firebase/functions/src/Services/Mail/AppMailTemplates.ts`
  (app-owned, outside the pristine manifest).
- `brand:generate` renders the whole set from `brand.kit` with
  content-hashed names and stamps `email.mark`.
- `design:check` D15 (starter surfaces wear the theme), honest
  `design:choose`, `--fold` shots, spinners count as loading, sr-only text
  and gradients no longer trip D2/D4, reserved test addresses pass D5.

Surface change: `RepobotThemeConfig` (`themeConfig.ts`) gains `direction`
and `surfaces`.

### Updating a project to v12

Nothing changes until the theme has a `direction`: without one every
surface renders as in v11. To adopt: `npm run design:adopt` (or add the
block by hand), `npm run brand:generate`, `npm run codegen:emails`,
`npm run migrate`. A project that hand-overrode the sign-in card, console
or checkout pages can delete those overrides once the tokens are set. A
project created before v12 must have
`firebase/functions/src/Services/Mail/AppMailTemplates.ts` (the kernel
refresh seeds it; copy it from the kernel if missing).

## v11: the console kit

The console look from our own products is now part of the design system,
as one themable copy: `web/design-system/src/console/`, imported in the app
as `@ui/console` (the registry `web/app/src/Theme/console.ts`, aliased in
`vite.config.ts`, `vitest.config.ts` and `tsconfig.json`). It holds the
console shell, table with pager and row actions, list toolbar, form dialog
and field groups, empty, loading and error states, stat tiles, code box with
CLI, TypeScript and curl tabs, docs layout, site header and footer, and an
icon set. See it at `/theme/console`; `docs/design/reference.md` ("The
console kit") says what it gives and when it helps. Nothing requires it.

Surface change: `APP_SHELL_VARIANTS` in `themeConfig.ts` (and
`appShellLayouts`) gains `console`, appended. The starter's
`repobot.theme.json` now ships `shell.variant: "console"`; a project keeps
whatever its own theme says.

### Updating a project to v11

Nothing to do: the kit is new files and an appended variant. A project
whose `repobot.theme.json` names a shell variant keeps it; to try the kit's
shell, set `shell.variant` to `console`. A project with its own copy of the
Z console (zpdf, zfreight, Alder) can move onto the kit with
`docs/design/console-kit-migration.md`.

## v10: template library retired

Every product built on this starter uses the `auth` pack (or `blank`); the
template library around them was removed.

Removed:

- 150 packs under `packs/` (games, sites, remixes, feature packs such as
  `chat`, `talk`, `agent`, `shop`, `saas`, `pdf`, `invoice`). `blank` and
  `auth` remain; `packs/approved.json` lists only them, so the CI compose
  gate runs two jobs instead of 129.
- The 5 Shopify standalone templates under `templates/`
  (`templates/approved.json` is now empty).
- The pack views under `web/app/src/View/` (78 directories), their routes in
  `App.tsx` and `Config/Router.ts`, their keys in `Config/activePack.ts`,
  their site chrome in `View/Site/packShell.ts`, their sign-in panel art,
  their tests, and the `/shop` storefront page.
- Pack imagery under `web/app/public/` (102 directories). Fonts stay: every
  family is referenced by a design-system marketing preset.
- The Drive helpers (web/app/src/Drive), two pack-only hooks in `web/app/src/Utils/`, the
  Template Studio dev gallery (`/__studio`), and the
  `verify-shop-integration` gate.

Kept: the kernel AI surface (`AiChatThread`, `useAiChat`, `useAiVoiceTurn`,
the Ai backend and the iOS twins; see `docs/ai.md`), payments including the
`/checkout/*` and `/subscribe` journeys, documents, the landing and site
renderers, the design system, and the backend example domains (Shop, Saas,
Cfo, Credit, Songs, Pitch, Drive, …), whose tables live in project
databases.

### Updating a project to v10

The update brings the new `App.tsx`, router and pack lists but does not
delete the retired directories, and those directories import modules that
no longer exist, so typecheck fails until they are gone:

```bash
node scripts/prune-retired-kernel-paths.mjs          # list the leftovers
node scripts/prune-retired-kernel-paths.mjs --apply  # delete them
```

The list lives in `packs/retired.json`. A retired view directory whose files
differ from its `.pristine-manifest.json` is kept and reported instead; move
anything you still need into your own files, then rerun with
`--apply --force`. If your `App.tsx` or `Config/Router.ts` still names a
removed pack page or route, delete those lines (the update reports them as
merge conflicts when the file was customized).
