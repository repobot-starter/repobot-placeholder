# iOS App

Location: `ios/`. SwiftUI + Apollo iOS 1.x (SPM) against the same GraphQL API as the web app. Architecture is Store → Component → View — read `ios/App/SWIFT_IOS_STORE_COMPONENT_PATTERN.md` before writing Swift. Exemplar screens mirror the kernel domains: sign-in (Identity), Projects list + create, Users list.

## Structure

- `ios/App/Config/` — `AppConfig` + three plist flavors: `Config.sandbox.plist` (local emulators, `AUTH_MODE=local`), `Config.dev.plist` and `Config.prod.plist` (`AUTH_MODE=builtin`; `GRAPHQL_URL` is stamped at build time by the iOS build pipeline — keep it empty in git; local runs use the git-ignored `Config.local.plist`; the auth endpoint is derived from it at runtime).
- `ios/App/Auth/` — `AuthClient` protocol with `LocalAuthClient` (sandbox dev JWT) and `BuiltinAuthClient` (email OTP + magic link against the kernel's auth service).
- `ios/App/GraphQL/` — `GraphQLClient` (Apollo wrapper with the auth interceptor), `Typedefs.swift` (aliases for generated types), `Operations/` (thin per-domain wrappers).
- `ios/App/Store/` — `AppStore` root; leaf stores `SessionStore`, `AppAlertStore`. State only.
- `ios/App/Components/` — behavior: `AuthComponent`, `ProjectComponent`, page components, feed services.
- `ios/App/View/` — SwiftUI views, theme tokens in `View/Theme/`.
- `ios/ApolloGraphql/Operations/**/*.graphql` — the ONLY place iOS GraphQL operations live.
- `ios/ApolloGraphql/AppGraphqlApi/` — generated Swift package; never edit by hand.

## Recipe: the schema changed (or you added an operation)

1. If you changed the backend, finish the backend work first (`Graphql/**/*.gql`, migrations, resolvers, `npm run codegen`).
2. Add/adjust operations in `ios/ApolloGraphql/Operations/<Domain>/*.graphql` (fragments + queries/mutations, mirroring the web operations).
3. Run `npm run graphql:ios:prebuild` — composes the schema from `Graphql/**/*.gql` and regenerates `AppGraphqlApi`. Commit the generated changes.
4. Surface new types via `ios/App/GraphQL/Typedefs.swift` and a wrapper in `ios/App/GraphQL/Operations/`.

## Recipe: add a screen

1. Operations first (recipe above), then a feed service or component method that calls `GraphQLClient`.
2. Page component in `ios/App/Components/Pages/` owning load/search/paginate state transitions (copy `ProjectsPageComponent`).
3. SwiftUI view in `ios/App/View/<Domain>/` observing the page component; register it in the shell nav config (`KernelShellView.swift` — see `docs/shell.md`) or push it from an existing screen.
4. The Xcode project uses file-system-synchronized groups: new files under `ios/App/` are picked up automatically — no pbxproj editing.

## Feature parity

Packs with the `IOS` capability keep web and iOS in parity: when you add a user-facing feature to `web/app`, add the iOS counterpart (same operations, same domain flow) or say explicitly why it is web-only.

The kernel's user-facing surfaces already have twins — compose them, never rebuild:

- **Settings Billing card + Billing Portal** (payments kernel): `SettingsView`'s billing section over `BillingComponent`/`BillingStore` mirrors the web `BillingCard` (`mySubscription`, status badge, `createBillingPortalSession`). Checkout/portal URLs open in the system browser via the `openURL` environment action — the same pattern the sign-in screen uses for OAuth — and the subscription reloads when the app foregrounds.
- **Subscribe flow** (saas exemplar): `View/Billing/SubscribeView.swift` is the twin of web's `/subscribe` — it starts `createSubscriptionCheckoutSession` on appear and opens the session's `checkoutUrl`. Present it from a pricing CTA; the Settings billing section offers it when the account has never subscribed (iOS has no marketing pricing route, so settings owns that CTA — on web the pricing page does).
- **Avatar upload** (storage kernel): `AvatarUploadComponent` runs the kernel lifecycle (`createUpload` → byte PUT via `StorageUploadClient` → `finalizeUpload` → `avatarUploadId` on the user), downscaling/JPEG-compressing picked photos (`AvatarImageProcessing`). The shell (`ShellProfile.avatarURL`) and settings render the PUBLIC `/file/<id>` serving URL.

Non-GraphQL endpoints are always derived from `GRAPHQL_URL` by swapping the trailing function name (`AppConfig.authURL`, `AiChatStreamClient.endpoint`, `StorageUploadClient.endpoint`) — never configured separately. The one extra config value is `WEB_ORIGIN` (the web twin's `window.location.origin`, which the payments kernel builds redirect URLs from): the sandbox plist points it at the Vite dev server and the runtime aligns its host with `GRAPHQL_URL`'s stamped LAN IP; deployed plists carry it stamped at build time, and an empty value disables the billing surfaces rather than failing the boot.

## Device capabilities

Users run this app on real hardware (TestFlight installs), so features that would use the phone's hardware should. The rails live in `ios/App/Capabilities/` — lifted from a production field-scanning app, composable, and already wired for permissions:

- **`Haptics`** — the app's haptic vocabulary (`success`/`error`/`warning`/`impact`/`selection`). Fire at moments of physical consequence, not on every tap.
- **`CameraPermission`** — explicit camera permission: check `state` before presenting any camera surface, `request()` on the user's first camera action, `openSystemSettings()` on denial. Never let a denied camera render as a silent black view.
- **`ArCameraView` + `ArFrameDelegate`** (`Capabilities/ArCamera/`) — the shared camera shell: an ARKit world-tracking session streaming frames to your camera component at ~60fps. A camera surface is always: create a component, embed `ArCameraView(arFrameDelegate: component)`, observe the component. `ARCamera` is the base class when you need tracking-state gating and AR anchor placement (`AugmentedReality`: raycasts, anchored checkmark badges).
- **`QrScannerCamera`** — QR scanning with an AR checkmark pinned on each scanned code (with the success haptic). `scannedValues` accumulates distinct payloads; `onScan` fires per code.
- **`PhotoCaptureCamera`** — square photo capture (`snapPhoto()` → observe `image`). Upload results through the storage kernel (`StorageUploadClient`), the same lifecycle as the avatar upload.
- **`ObjectDetector`** — generic CoreML detection over camera frames: drop a detection `.mlpackage` into the Xcode project, inject it in the initializer, call `detect`/`detectCenterObject` per frame (gated, like `QrScannerCamera` gates).
- **`PushComponent`** (`Components/`) — APNs registration end to end: the Settings "Notifications" card requests permission on explicit enable and registers the device token via `registerPushDevice`. Send through the backend push kernel; never invent a parallel channel.

The camera usage string lives in `App/Info.plist` (`NSCameraUsageDescription`) — keep it honest about what the app actually uses the camera for.

## Building and testing

```bash
npm run graphql:ios:prebuild   # regenerate AppGraphqlApi after schema/operation changes
npm run check:ios              # sandbox-flavor simulator build + Mac Catalyst build (no signing)
```

The plain build (what a checker runs; Swift packages are pinned in `Package.resolved`, so there is no separate resolve step):

```bash
xcodebuild -project ios/App.xcodeproj -scheme Development -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

Use your scheme's name once renamed. Debug simulator builds compile for this Mac's architecture only (`ARCHS[sdk=iphonesimulator*] = $(NATIVE_ARCH_ACTUAL)`), not arm64 and x86_64.

Unit tests (`ios/AppTests/`) run via the Sandbox scheme:

```bash
xcodebuild -project ios/App.xcodeproj -scheme Sandbox \
  -destination 'platform=iOS Simulator,name=iPhone 16' CODE_SIGNING_ALLOWED=NO test
```

Local device/simulator runs against the sandbox backend need `npm run dev:up` and `npm run bootstrap:env` first; the `Stamp Sandbox Config` build phase copies the local dev JWT and rewrites localhost to your LAN IP.

CI builds run in `.github/workflows/ios-build.yml` (dispatched by the Repobot platform for simulator previews and TestFlight deploys).

TestFlight builds run one lane of the project's own, `testflight_archive` in `ios/fastlane/Fastfile`: the Development scheme's Release archive with `FLAVOR=dev`, ad-hoc signed (`CODE_SIGN_IDENTITY=-`, no team, no profile) with the entitlements file on the `AppIOS` target only. That runner has no signing identity and no App Store Connect key. Spaceboy's build service then checks the archive (this build's bundle id, one app, no extensions, known entitlements) on a separate runner, re-signs it with the Apple connection's one distribution identity and the App Store profile the platform made, and uploads it with its own pinned fastlane. The bundle id derives from the environment's deploy slug, and the person creates the App Store Connect app record once (New App, the bundle id, any SKU), which Apple does not let an API key do. Keep the app free of extensions: Spaceboy signs exactly one app per build. Everything is env-driven: never hardcode key ids, team ids, or bundle ids in the Fastfile.

## Running against development (agents: start here)

```bash
npm run ios:resolve            # Swift packages; `check:ios` runs it for you. Run it once after a fresh clone.
spaceboy app config            # `spaceboy push` already did this; writes ios/App/Config/Config.local.plist (npm run app:config works too)
xcodebuild -project ios/App.xcodeproj -scheme Development -destination 'id=<simulator udid>' \
  -derivedDataPath build CODE_SIGNING_ALLOWED=NO build
xcrun simctl install booted "build/Build/Products/Development (Debug)-iphonesimulator/BaseApp.app"
npm run ios:signin -- --email name@example.com    # signed in, no sign-in screen, no "Open in app?" dialog
```

- **`Config.local.plist` is git-ignored.** The Development scheme's Debug build reads it over the empty values in `Config.dev.plist` (non-empty keys win: `GRAPHQL_URL`, `WEB_ORIGIN`, ...). `spaceboy push` writes it (and the Android twin) after every successful development deploy, from the same values it prints; `spaceboy app config` or `npm run app:config` (scripts/app-config.mjs) writes it on demand. Pointing the app at development never dirties the tree, so `push` needs no `--allow-dirty`. Rebuild after writing it. It is not compiled into Release builds.
- **Never commit endpoint URLs.** Do not paste the development `GRAPHQL_URL` (dev-sites, run.app, cloudfunctions) into `Config.dev.plist`, `config.properties` or any committed file, and never disable the `Check App Config` phase. Run `spaceboy app config`; `spaceboy push` and deploys rewrite the git-ignored files, and local, checker and CI builds read them. `scripts/check-committed-endpoints.mjs` (run by `npm run check`) fails on a committed endpoint URL.
- **No config, no build.** The `Check App Config` build phase (`ios/check-app-config.sh`, first in the `AppIOS` target) fails the build with the command to run when the effective `GRAPHQL_URL` is empty, instead of producing an app that stops at launch. Sandbox builds (local emulators) and client-only projects skip it; Spaceboy's build pipeline passes it by stamping `Config.dev.plist`.
- **The app's name, bundle id and scheme** live in `ios/Project.xcconfig` (`APP_DISPLAY_NAME`, `APP_BUNDLE_ID`, `APP_SCHEME`). Change all three in one step, the Android app too: `spaceboy app rename "Run Club"` (or `node scripts/rename-app.mjs "Run Club" [--scheme RunClub] [--bundle-id com.example.runclub]`). It renames the Development scheme to `RunClub` (Sandbox and Production keep their names) and keeps `ios/App.xcodeproj`; then `xcodebuild -project ios/App.xcodeproj -scheme RunClub ...` builds it. Never replace `ios/` to get a scheme. `APP_DISPLAY_NAME` feeds `CFBundleDisplayName` and the sign-in heading fallback; TestFlight builds take it from the workflow's environment.
- **Your own bundle identifier.** The app ships as `$(APP_BUNDLE_ID)-dev` (Development), `$(APP_BUNDLE_ID)-sandbox` and `$(APP_BUNDLE_ID)` (Production), `base-app` until renamed. Native Sign in with Apple and iPhone push only work once the backend knows it: `spaceboy environments ios-bundle-id development --set com.example.app.dev` (and `production --set com.example.app`), then deploy. The backend uses it as the Sign in with Apple audience (`APPLE_SIGNIN_BUNDLE_ID`) and the APNs topic (`APNS_BUNDLE_ID`); one ID per project in an organization. The person registers the ID in their Apple Developer account (Identifiers, with Push Notifications and Sign in with Apple) in the same team as the connected keys: spaceboy.ai/docs/agents/swiftui-sign-in-and-push.md has the steps. Debug builds from Xcode get push through Apple's sandbox gateway (`docs/push.md`); account deletion is in Settings (`docs/auth.md`, "Deleting an account").
- **`ios:signin`** mints a development test session (`spaceboy app signin --send-code`, reserved `name@example.com` addresses only) and relaunches the installed app with `-SpaceboyTestSession`, which `App/Auth/DevSessionInjector.swift` stores like a normal sign-in. It exists only in Debug builds of the `dev` flavor.

## iPad, Mac and Vision Pro

One target (`AppIOS`), one codebase, three more destinations. Nothing per
device to write for navigation: the kernel shell adapts.

| Destination | How it runs                                                   | Build                                                                                                                                          |
| ----------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| iPhone      | `AppIOS`, device family 1                                     | `-destination 'platform=iOS Simulator,name=<iPhone>'`                                                                                          |
| iPad        | same app, device family 2                                     | `-destination 'platform=iOS Simulator,name=<iPad>'`                                                                                            |
| Mac         | Mac Catalyst, "Optimize for Mac" (family 6), same bundle id   | `npm run build:ios:mac`, or `-destination 'platform=macOS,variant=Mac Catalyst' CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=` |
| Vision Pro  | the iPad app, "Designed for iPad" (no native visionOS target) | the iOS device build; needs a visionOS simulator runtime to try locally                                                                        |

**Layout.** `NavigationShellView` picks its chrome from the horizontal size
class (`ShellLayout`): regular width (iPad full screen, Mac, Vision Pro)
gets a persistent `NavigationSplitView` sidebar built from the same
`ShellNavSection`s, with the content in the detail column; compact width
(iPhone, iPad Slide Over) keeps the top bar and drawer. Both host the
content in a `NavigationStack`, so `NavigationLink` pushes work everywhere.
Don't branch on `UIDevice` idiom for layout; use the size class.

**Mac.** The menu bar comes from `ShellCommands` (published by the shell as a
focused value): Settings… (⌘,) selects the shell's `settingsItemId`; File >
Sign Out; Go lists the top-level nav items on ⌘1–⌘9; View > Show Sidebar.
Edit, Window and New Window (⌘N) are the system's. Bind a screen's primary
"new" action to ⇧⌘N and refresh to ⌘R, as `ProjectsListView` does; nav items'
`hotkey` stays ⇧⌘<key>. `.macWindowSizing()` on the root view sets the
900×600 minimum window. Mac-only entitlements live in
`App/AppMac.entitlements` (sandbox, network client, camera, microphone); a
Mac App Store build needs the sandbox, and the sandbox blocks the API
without `network.client`.

**What is guarded.** `DeviceSupport` answers at runtime: `supportsArCamera`
(false on Mac, Vision Pro and the simulator), `supportsLiDAR`,
`supportsHaptics` (phone only; haptics are silent elsewhere), `isMac`.
`ArCameraView`, and so QR scanning, photo capture and object detection,
renders `CameraUnavailableView` instead of starting ARKit, so camera
features need no checks of their own. Code that must not exist on the Mac
goes under `#if !targetEnvironment(macCatalyst)`. Sign-in (email code, Apple,
OAuth) and the Apollo client are the same code on every destination: same
API, same access rules.

**Signing in without the form.** `npm run ios:signin -- --email name@example.com
--device <udid>` for a simulator (iPhone or iPad); `--mac-app
"build/Build/Products/Development (Debug)-maccatalyst/BaseApp.app"` for a
Catalyst build (it opens a new instance with the session).

## Never

- No GraphQL documents outside `ios/ApolloGraphql/Operations/`.
- No network calls or Apollo usage in stores or views (components only).
- No secrets or real endpoint values committed in the dev/prod plists.
- Never edit `ios/ApolloGraphql/AppGraphqlApi/` or `ios/ApolloGraphql/Generated/` by hand.
