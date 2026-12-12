# Kernel changelog

One entry per `kernel-contract.json` version that changes what a project
gets from a kernel update. Newest first.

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

- `GraphqlServer.ts` is not refreshed. To serve browser tickets, give
  `GraphqlRequestContext` a `requestOrigin` from `req.headers.origin` as this
  kernel's `GraphqlServer.ts` does. Without it `liveTicket` issues native
  tickets only, which no web page can open.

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
