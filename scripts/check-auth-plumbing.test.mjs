import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { checkAuthPlumbing } from "./check-auth-plumbing.mjs"

const SCRIPT = fileURLToPath(new URL("./check-auth-plumbing.mjs", import.meta.url))
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("the real repository passes", () => {
    const stdout = execFileSync(process.execPath, [SCRIPT, REPO_ROOT], { encoding: "utf8" })
    assert.match(stdout, /OK/)
})

// Negative test: the observed bug — a pack view hand-rolls the documents
// transport with its own token acquisition, exactly what the PDF generator
// and invoice packs shipped before 8cff2e6.
test("calling the raw documents transport from a page is a violation", () => {
    const failures = checkAuthPlumbing({
        "web/app/src/View/Quotes/QuotePage.tsx": [
            'import { generateDocumentPdf } from "@base/core"',
            "const generated = await generateDocumentPdf(endpoint, request, { authToken: token })",
        ].join("\n"),
    })
    assert.equal(failures.length, 2, failures.join("\n"))
    assert.match(failures[0], /QuotePage\.tsx:1/)
    assert.match(
        failures[0],
        /generateAuthenticatedDocumentPdf/,
        "the failure must name the shared helper to use instead",
    )
    assert.match(failures[0], /Invalid local auth token/)
})

// Negative test: resurrecting the duplicated pre-fix helper by copy-paste.
test("a copy-pasted acquireDocumentsAuthToken is a violation", () => {
    const failures = checkAuthPlumbing({
        "web/app/src/View/Quotes/quoteAuth.ts":
            "async function acquireDocumentsAuthToken(authClient) { return authClient.getToken() }",
    })
    assert.equal(failures.length, 1)
    assert.match(failures[0], /raw documents transport/)
})

// Negative test: a page attaches the session token to its own fetch — the
// general form of the class, for any authenticated endpoint.
test("a hand-rolled Authorization header outside the shared transports is a violation", () => {
    const failures = checkAuthPlumbing({
        "web/app/src/View/Reports/ReportsPage.tsx": [
            "const token = await runtime.authClient.getToken()",
            "const response = await fetch(endpoint, {",
            "    headers: { Authorization: `Bearer ${token}` },",
            "})",
        ].join("\n"),
    })
    assert.equal(failures.length, 1, failures.join("\n"))
    assert.match(failures[0], /ReportsPage\.tsx:3/)
    assert.match(failures[0], /shared Apollo client/)
    assert.match(failures[0], /check-auth-plumbing\.mjs/, "must say where a new helper gets sanctioned")
})

// Negative test: reading or writing the persisted token directly.
test("touching localAuthToken outside the kernel auth client is a violation", () => {
    const failures = checkAuthPlumbing({
        "web/app/src/View/Reports/ReportsPage.tsx":
            'const token = localStorage.getItem("base.localAuthToken")',
        "templates/shopify/assets/session.js": 'window.token = localStorage["base.localAuthToken"]',
    })
    assert.equal(failures.length, 2, failures.join("\n"))
    assert.match(failures[0], /runtime\.authClient/)
    assert.match(failures[1], /session\.js:1/)
})

test("the shared transports and the recovery helper are sanctioned", () => {
    const failures = checkAuthPlumbing({
        "web/core/src/Auth/LocalAuthClient.ts": 'const STORAGE_KEY = "base.localAuthToken"',
        "web/core/src/Auth/BuiltinAuthClient.ts": "headers.Authorization = `Bearer ${bearerToken}`",
        "web/core/src/Graphql/createApolloClient.ts": "authorization: `Bearer ${token}`,",
        "web/core/src/Documents/DocumentsApi.ts": "headers.Authorization = `Bearer ${options.authToken}`",
        "web/core/src/index.ts": "    generateDocumentPdf,",
        "web/app/src/Config/documentsAuth.ts": "generate: generateDocumentPdf,",
    })
    assert.deepEqual(failures, [])
})

test("session bootstrap through the auth client and unauthenticated fetches are permitted", () => {
    const failures = checkAuthPlumbing({
        "web/app/src/View/Interpreter/InterpreterPage.tsx": [
            "if ((await runtime.authClient.getToken()) === null) {",
            "    await runtime.authClient.signInAnonymously()",
            "}",
        ].join("\n"),
        "web/app/src/View/PdfGenerator/PdfGeneratorPage.tsx":
            "const templates = await fetchDocumentTemplates(documentsEndpoint())",
    })
    assert.deepEqual(failures, [])
})

test("generated codegen output and non-code files are ignored", () => {
    const failures = checkAuthPlumbing({
        "web/app/src/generated/graphql/types.ts": 'headers: { Authorization: "Bearer x" }',
        "web/app/src/View/Reports/notes.md": "attach `Authorization: Bearer <token>` by hand",
    })
    assert.deepEqual(failures, [])
})

test("the authenticatedFetch helper may build the Authorization header; a page may not", () => {
    const line = 'headers.set("Authorization", `Bearer ${token}`)'
    assert.deepEqual(checkAuthPlumbing({ "web/app/src/Config/authenticatedFetch.ts": line }), [])
    const failures = checkAuthPlumbing({ "web/app/src/View/Quotes/QuotePage.tsx": line })
    assert.equal(failures.length, 1)
    assert.match(failures[0], /authenticatedFetch/)
})

// Phones: a hand-rolled client (20 Dec 2026), in short.
test("a phone screen that hand-rolls an /api call is a violation that names api.get/post", () => {
    const failures = checkAuthPlumbing({
        "ios/App/Sample/ClientAPI.swift": [
            'var request = URLRequest(url: appConfig.resolvedWebOrigin!.appendingPathComponent("api/rides"))',
            'request.setValue("Bearer \\(session.accessToken)", forHTTPHeaderField: "Authorization")',
        ].join("\n"),
        "android/app/src/main/kotlin/com/example/sample/ClientApi.kt": [
            "private val client = OkHttpClient()",
            'val request = Request.Builder().url("${appConfig.resolvedWebOrigin}/api/rides")',
            '    .header("Authorization", "Bearer ${session.accessToken}").build()',
        ].join("\n"),
    })
    assert.equal(failures.length, 4, failures.join("\n"))
    assert.match(failures[0], /ClientAPI\.swift:1 — the app's origin/)
    assert.match(failures[1], /ClientAPI\.swift:2 — the session token/)
    assert.match(failures[2], /ClientApi\.kt:2 — the app's origin/)
    assert.match(failures[3], /ClientApi\.kt:3 — the session token/)
    for (const failure of failures) assert.match(failure, /api\.get\/post\("\/api\/\.\.\."\)/)
})

// The real client from the run, as a fixture: it reads `config.webOrigin` and
// passes the token as a parameter, which the first phone markers did not see.
test("a hand-rolled ClientAPI (webOrigin, 10 s URLSession) is a violation that says what to use", () => {
    const source = readFileSync(new URL("./fixtures/ClientAPI.swift.txt", import.meta.url), "utf8")
    const failures = checkAuthPlumbing({ "ios/App/Sample/SampleApp.swift": source })
    assert.ok(failures.length > 0, "the hand-rolled ClientAPI must be flagged")
    assert.match(failures[0], /api\.get\/post\("\/api\/\.\.\."\)/)
    assert.match(failures[0], /ApiClient/)
    assert.equal(failures[0].split("\n").length, 2, "the message is one line plus the offending code line")
})

test("a hand-rolled client reading the backend origin from any config field is a violation", () => {
    const failures = checkAuthPlumbing({
        "ios/App/Net/Backend.swift": [
            "let url = config.siteURL.appendingPathComponent(path)",
            "let (data, _) = try await URLSession.shared.data(from: url)",
        ].join("\n"),
        "android/app/src/main/kotlin/com/example/net/Backend.kt": [
            "val connection = URL(BuildConfig.API_URL + path).openConnection() as HttpURLConnection",
        ].join("\n"),
        "android/app/src/main/kotlin/com/example/net/Backend2.kt": [
            "val request = Request.Builder().url(config.backendHost + path).build()",
            "OkHttpClient().newCall(request).execute()",
        ].join("\n"),
    })
    assert.equal(failures.length, 3, failures.join("\n"))
})

test("a phone call to a third-party API passes", () => {
    const failures = checkAuthPlumbing({
        "ios/App/Weather/WeatherClient.swift": [
            'let url = URL(string: "https://api.weather.example/v1/forecast")!',
            "let (data, _) = try await URLSession.shared.data(from: url)",
        ].join("\n"),
        "android/app/src/main/kotlin/com/example/Weather.kt": [
            'val request = Request.Builder().url("https://api.weather.example/v1/forecast").build()',
            "OkHttpClient().newCall(request).execute()",
        ].join("\n"),
    })
    assert.deepEqual(failures, [])
})

test("the token alone, read outside the api client, is a violation", () => {
    const failures = checkAuthPlumbing({
        "ios/App/View/Rides/RidesView.swift": "let token = await sessionProvider.accessToken()",
    })
    assert.equal(failures.length, 1, failures.join("\n"))
})

// The known false positives, read from the real files so the test follows them.
test("the kernel's own phone files that look like plumbing pass", () => {
    const real = (file) => readFileSync(path.join(REPO_ROOT, file), "utf8")
    const files = Object.fromEntries(
        [
            "ios/App/Components/AiVoice/AiVoiceRealtimeBridge.swift", // a client secret as Bearer, next to URLRequest
            "ios/App/Components/Components.swift", // passes the origin on; builds no request
            "android/app/src/main/kotlin/com/baseapp/android/components/AppComponents.kt", // the same
            "ios/App/Config/Config.swift",
            "android/app/src/main/kotlin/com/baseapp/android/config/AppConfig.kt",
        ].map((file) => [file, real(file)]),
    )
    assert.match(
        files["ios/App/Components/AiVoice/AiVoiceRealtimeBridge.swift"],
        /URLRequest[\s\S]*"Bearer \\\(clientSecret\)"/,
    )
    assert.match(files["ios/App/Components/Components.swift"], /resolvedWebOrigin/)
    assert.match(
        files["android/app/src/main/kotlin/com/baseapp/android/components/AppComponents.kt"],
        /resolvedWebOrigin/,
    )
    assert.deepEqual(checkAuthPlumbing(files), [])
})

test("Auth, Api, the GraphQL client and phone unit tests may read the token", () => {
    const line = 'request.setValue("Bearer \\(session.accessToken)", forHTTPHeaderField: "Authorization")'
    const failures = checkAuthPlumbing({
        "ios/App/Auth/BuiltinAuthClient.swift": line,
        "ios/App/Api/ApiClient.swift": line,
        "ios/App/GraphQL/GraphQLClient.swift": line,
        "android/app/src/main/kotlin/com/baseapp/android/auth/BuiltinAuthClient.kt": "session.accessToken",
        "android/app/src/main/kotlin/com/baseapp/android/api/ApiClient.kt": "session.accessToken",
        "android/app/src/main/kotlin/com/baseapp/android/graphql/GraphQLClient.kt": "session.accessToken",
        "android/app/src/test/kotlin/com/baseapp/android/ApiClientTest.kt": "session.accessToken",
    })
    assert.deepEqual(failures, [])
})

test("the backend address matches case-insensitively; config fields named for a third party pass", () => {
    const file = (line) => ({
        "android/app/src/main/kotlin/com/example/Client.kt": ["val client = OkHttpClient()", line].join("\n"),
    })
    assert.equal(checkAuthPlumbing(file("val url = BuildConfig.BACKEND_HOST + path")).length, 1)
    assert.equal(checkAuthPlumbing(file("val url = config.apiBaseUrl + path")).length, 1)
    assert.deepEqual(checkAuthPlumbing(file("val url = config.supportURL")), [])
    assert.deepEqual(checkAuthPlumbing(file("val url = config.imageBaseUrl + id")), [])
    assert.deepEqual(checkAuthPlumbing(file("val url = BuildConfig.MAPS_API_URL")), [])
})
