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
    "https://run-club.dev-sites.spaceboy.ai/graphql",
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
