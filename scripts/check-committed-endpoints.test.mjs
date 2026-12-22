import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { checkCommittedEndpoints } from "./check-committed-endpoints.mjs"

const SCRIPT = fileURLToPath(new URL("./check-committed-endpoints.mjs", import.meta.url))
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("the real repository passes", () => {
    assert.match(execFileSync(process.execPath, [SCRIPT, REPO_ROOT], { encoding: "utf8" }), /OK/)
})

for (const url of [
    "https://club-app.dev-sites.spaceboy.ai/graphql",
    "https://graphql-abc-uc.a.run.app",
    "https://us-central1-x.cloudfunctions.net/graphql",
]) {
    test(`a committed ${url} fails with the instruction`, () => {
        const failures = checkCommittedEndpoints({
            "ios/App/Config/Config.dev.plist": `<string>${url}</string>`,
            "android/app/src/development/assets/config.properties": `GRAPHQL_URL=${url}`,
        })
        assert.equal(failures.length, 2, failures.join("\n"))
        assert.match(failures[0], /Never commit endpoint URLs/)
        assert.match(failures[0], /spaceboy app config/)
        assert.match(failures[0], /do not disable the config check/)
    })
}

test("git-ignored local files, docs and empty values pass", () => {
    assert.deepEqual(
        checkCommittedEndpoints({
            "ios/App/Config/Config.local.plist": "<string>https://a.dev-sites.spaceboy.ai</string>",
            "ios/App/Config/Config.dev.plist": "<key>GRAPHQL_URL</key><string></string>",
            "docs/x.md": "https://a.dev-sites.spaceboy.ai",
        }),
        [],
    )
})

test("a base URL hard-coded in Swift or Kotlin source fails", () => {
    const failures = checkCommittedEndpoints({
        "ios/App/Sample/ClientAPI.swift":
            'static let base = URL(string: "https://sample-app.dev-sites.spaceboy.ai")!',
        "android/app/src/main/kotlin/com/example/sample/ClientApi.kt":
            'const val BASE = "https://sample-app.dev-sites.spaceboy.ai"',
        "ios/AppTests/ClientAPITests.swift": 'let base = "https://sample-app.dev-sites.spaceboy.ai"',
    })
    assert.equal(failures.length, 2, failures.join("\n"))
    assert.match(
        failures[0],
        /ClientAPI\.swift:1: committed endpoint URL "sample-app\.dev-sites\.spaceboy\.ai"/,
    )
    assert.match(failures[1], /ClientApi\.kt:1/)
})
