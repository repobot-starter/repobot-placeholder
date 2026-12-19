# Phone apps, native clients, scripts and bots

Moved from `AGENTS.md`.

## Mobile parity

This section applies only when the project targets mobile: `repobot.deploy.json`
lists `IOS` or `ANDROID` under `platforms` (set at project setup; add it
yourself when the user asks for a mobile app). The `IOS`/`ANDROID` entries
under `capabilities` only mean the native code ships in the tree. A web-only
request never needs changes under `ios/` or `android/`.

If this project targets iOS, user-facing
features should land on both web and iOS. After backend schema changes, run
`npm run graphql:ios:prebuild` to regenerate the Swift API. Full recipes:
`docs/ios-app.md`.

If this project targets Android, the same applies to Android:
after backend schema changes, run `npm run graphql:android:prebuild` to
recompose the schema. Full recipes: `docs/android-app.md`.

You never decide which platform checks to run: `npm run check:all` reads
`repobot.deploy.json` and covers exactly what this project is built for —
including the iOS/Android builds where the machine has the toolchain, and
skipping them (explicitly, in its output) where it doesn't; the platform
builds native apps remotely.

Native device capabilities are rails, not suggestions — users install these
apps on real phones (TestFlight / APK), so features that need the hardware
should use it. In `ios/App/Capabilities/`: `Haptics` (fire at moments of
physical consequence — a scan landing, a save committing), `CameraPermission`
(check before showing any camera surface; route denial to
`openSystemSettings()`), `QrScannerCamera` + `ArCameraView` (QR scanning
with AR checkmarks anchored on the scanned codes), `PhotoCaptureCamera`
(square photo capture; upload through the storage kernel),
and `ObjectDetector` (generic CoreML detection — drop a `.mlpackage` into
the Xcode project and inject it). All of them compose the same
`ArCameraView` shell, so a camera surface is: create the camera component,
embed `ArCameraView(arFrameDelegate: camera)`, observe the component.
Push notifications are wired end to end (`PushComponent` + the Settings
"Notifications" card); notify through the backend push kernel rather than
inventing a channel.

## Calling the backend from a native app (Swift/Kotlin)

A native app of your own (not `ios/` or `android/` of this tree) talks to the
deployed backend over plain HTTPS. Nothing here needs the web bundle.

**Where.** `spaceboy envs --json` (and the end of `spaceboy push`) print each
environment's `siteUrl`, `graphqlUrl` and `authUrl`. They are one address with
two function names: `<prefix>__graphql__request__api` is the GraphQL API
(POST JSON, `{"query", "variables"}`) and `<prefix>__auth__request__api` the
sign-in service. Locally (`npm run dev:up`) they are
`http://127.0.0.1:<functions port>/demo-repobot-base/us-central1/` plus the
function name; the port is in `.dev/functions-port`.

**Sign in with an emailed code.** All calls are `POST` with a JSON body to
`<authUrl>/<path>`; no header is needed.

1. `/otp` with `{"email": "a@b.com"}` mails a 6-digit code. It answers `{}`.
   A second request for the same address within a minute is refused; wait.
2. `/verify` with `{"email", "code"}` answers
   `{"access_token", "token_type": "bearer", "expires_in": 3600, "refresh_token", "email"}`.
   If the user has two-step sign-in on, it answers `{"mfa_required": true, "challenge_token"}`
   instead; finish with `/mfa/verify` (`{"challenge_token", "code"}`).
3. Send every GraphQL request with `Authorization: Bearer <access_token>`.
   Without a valid token only the API's public operations run; the rest answer 401.
4. Before the hour is up, `/token` with
   `{"grant_type": "refresh_token", "refresh_token": "<refresh_token>"}`
   answers a new session in the same shape. Each refresh token works once
   (60 days): store the new one every time. Using an old one again signs the
   person out everywhere. `/signout` with `{"refresh_token"}` ends the session.

Guests: `/anonymous` (empty body) answers the same session shape for the
"continue as guest" user. Other paths (`/signup`, `/token` with
`grant_type: "password"`, `/apple/native`) are in
`firebase/functions/src/Services/Identity/BuiltinAuth/AuthHttpApi.ts`. On a development environment
a reserved test address (`name@example.com`) mails nothing: the code is kept
in the development test inbox, `spaceboy mail test-inbox --email name@example.com --json`
(reading a code deletes it), and `spaceboy app signin --email name@example.com --send-code`
does the whole sign-in and prints the session (`accessToken` with `--json`).

The starter's own `ios/` and `android/` apps: `spaceboy push` points plain
local builds at development after each development deploy, through
git-ignored files (`ios/App/Config/Config.local.plist`,
`android/app/src/developmentDebug/assets/config.local.properties`; no dirty
tree). `spaceboy app config` (or `npm run app:config`) writes them on demand,
and a build without them stops with that instruction. On iOS,
`npm run ios:signin -- --email name@example.com` signs it in with no prompt
(Debug builds only). Give both apps your product's name, bundle id and
scheme with `spaceboy app rename "Run Club"` (never replace `ios/` or
`android/`); details in `docs/ios-app.md`.

The same `ios/` app runs on iPad (the kernel shell switches to a sidebar in
regular width), on the Mac through Mac Catalyst (`npm run build:ios:mac`;
menus, ⌘ shortcuts and window size come from the shell) and on Vision Pro as
"Designed for iPad". Do not add targets or branch on the device for
navigation. Hardware features check `DeviceSupport` (the AR camera is absent
on Mac, Vision Pro and the simulator; `ArCameraView` already shows a
message there). `ios:signin --mac-app <BaseApp.app>` signs in a Mac build.
Details: `docs/ios-app.md`, "iPad, Mac and Vision Pro".

```swift
import Foundation

enum Backend {
    // From `spaceboy envs --json`.
    static let authURL = URL(string: "https://REGION-PROJECT.cloudfunctions.net/PREFIX__auth__request__api")!
    static let graphqlURL = URL(string: "https://REGION-PROJECT.cloudfunctions.net/PREFIX__graphql__request__api")!
    static var accessToken: String?
    static var refreshToken: String?

    static func post(_ url: URL, _ body: [String: Any]) async throws -> [String: Any] {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if url == graphqlURL, let accessToken {
            request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    }

    static func sendCode(email: String) async throws {
        _ = try await post(authURL.appending(path: "otp"), ["email": email])
    }

    static func verify(email: String, code: String) async throws {
        let session = try await post(authURL.appending(path: "verify"), ["email": email, "code": code])
        accessToken = session["access_token"] as? String
        refreshToken = session["refresh_token"] as? String   // persist both in the Keychain
    }

    static func refresh() async throws {
        let session = try await post(authURL.appending(path: "token"),
                                     ["grant_type": "refresh_token", "refresh_token": refreshToken ?? ""])
        accessToken = session["access_token"] as? String
        refreshToken = session["refresh_token"] as? String   // the old one is now spent
    }

    static func graphql(_ query: String, variables: [String: Any] = [:]) async throws -> [String: Any] {
        try await post(graphqlURL, ["query": query, "variables": variables])
    }
}
```

**On the local stack** the GraphQL function runs with `AUTH_MODE=local` and
accepts only a local-only token, not the sign-in service's. Get one with
`npm run dev:token` (prints one line; `-- --out <file>` writes it with mode
0600 instead; `-- --email a@b.test --sub some-user` picks another local user).
Send it as `Authorization: Bearer <token>` to the local GraphQL URL. You never
read `.env.local`. `/otp`, `/verify` and `/anonymous` do not work locally; to
exercise the real sign-in flow, deploy to development (`spaceboy push`).

**Live updates** in the phone apps: `.live([...]) { event in ... }` (SwiftUI)
and `LiveEffect(listOf(...)) { event -> ... }` (Compose) follow live topics
without polling. In an app of your own, `Backend.graphql` above is all you
need: `docs/live.md`, "Live updates on iPhone and Android" has a Swift and a
Kotlin `follow` function (ticket, then the stream, polling while live is off).

## Scripts, bots and desktop tools (access tokens)

Anything that is not a person in a browser or the phone apps (a script, a
CLI, a bot, a cron job, a kiosk, a desktop tool) calls the GraphQL API with a
**personal access token**, never with a session copied from a browser or a
phone. A refresh token used from two places signs that person out on every
device. Full guide: `docs/clients.md`.

- A token (`sbat_...`, sent as `Authorization: Bearer <token>`) runs as the
  user who created it: same user, same account, every authorization rule
  unchanged. Read-only tokens are refused on every mutation; a token is an
  operator only if an operator created it with `operator: true`. The user is
  emailed for every new token; a read-write or longer-than-30-day token needs
  a sign-in by the same session in the last 10 minutes; a password change revokes them all, and
  a refresh-token replay revokes the ones created from that session. Each
  use records the caller's IP and User-Agent.
- Create one in the app (Settings → Access tokens), with the
  `createAccessToken` mutation while signed in, or on development with
  `spaceboy app token create --name "<what uses it>"` (`--read-only`,
  `--days`, `--persona`). The secret is shown once; keep it in an environment
  variable or the keychain, never in git.
- **A bot gets its own user** (its own address, invited into the account it
  works in, with the narrowest token that works), never a person's token or
  session.
- TypeScript callers use the generated client in `client/`: add the
  operation to `client/operations/*.graphql`, run `npm run codegen`, then
  `createClient({ url, token }).request(SomeDocument, variables)`.
  `npm run client:pack` builds an installable tarball. Node 20+, Bun and
  Deno; no browser APIs.
