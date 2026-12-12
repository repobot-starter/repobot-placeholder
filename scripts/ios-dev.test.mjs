// `npm run ios:config` / `ios:signin` build the right plist and launch command.
import assert from "node:assert/strict"
import { test } from "node:test"
import { buildSessionArgument, launchCommand, pickDevelopmentEnv, renderLocalPlist } from "./ios-dev.mjs"

test("picks the development environment's URLs", () => {
    const picked = pickDevelopmentEnv([
        { name: "production", target: "PRODUCTION", graphqlUrl: "https://prod/x__graphql__request__api" },
        {
            name: "development",
            target: "DEVELOPMENT",
            graphqlUrl: "https://dev/x__graphql__request__api",
            siteUrl: "https://dev.example.app",
        },
    ])
    assert.equal(picked.graphqlUrl, "https://dev/x__graphql__request__api")
    assert.equal(picked.webOrigin, "https://dev.example.app")
})

test("refuses when development has no graphqlUrl", () => {
    assert.throws(
        () => pickDevelopmentEnv([{ name: "development", target: "DEVELOPMENT" }]),
        /no development environment with a graphqlUrl/,
    )
})

test("renders an escaped plist and skips empty values", () => {
    const plist = renderLocalPlist({ GRAPHQL_URL: "https://a/b?x=1&y=2", WEB_ORIGIN: "" })
    assert.match(plist, /<key>GRAPHQL_URL<\/key>\s*<string>https:\/\/a\/b\?x=1&amp;y=2<\/string>/)
    assert.doesNotMatch(plist, /WEB_ORIGIN/)
})

test("session argument carries the token and expiry the app decodes", () => {
    const parsed = JSON.parse(
        buildSessionArgument({ accessToken: "t", expiresInSeconds: 900, email: "a@example.com" }),
    )
    assert.deepEqual(parsed, { accessToken: "t", expiresIn: 900, email: "a@example.com" })
    assert.throws(() => buildSessionArgument({}), /accessToken/)
})

test("launch command terminates a running copy and passes the argument", () => {
    const [cmd, args] = launchCommand({ sessionArgument: "{}" })
    assert.equal(cmd, "xcrun")
    assert.deepEqual(args, [
        "simctl",
        "launch",
        "--terminate-running-process",
        "booted",
        "base-app-dev",
        "-SpaceboyTestSession",
        "{}",
    ])
})

test("launches a Mac Catalyst build with open --args", () => {
    const [cmd, args] = launchCommand({ sessionArgument: "{}", macApp: "build/BaseApp.app" })
    assert.equal(cmd, "open")
    assert.deepEqual(args, ["-n", "build/BaseApp.app", "--args", "-SpaceboyTestSession", "{}"])
})
