// Plain local builds of the phone apps point at development through
// git-ignored overlays (scripts/app-config.mjs), and a build without them
// stops with the command to run instead of producing an app that crashes at
// launch (Running Club practice round 3, 18 Dec 2026: both starter apps were
// built with plain commands, had an empty GRAPHQL_URL and died on start).
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
    ANDROID_LOCAL_CONFIG,
    authMethodsFromDeployManifest,
    IOS_LOCAL_CONFIG,
    main,
    pickDevelopmentEnv,
    renderLocalProperties,
    writeAppConfig,
} from "./app-config.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (relative) => readFileSync(path.join(root, relative), "utf8")
const URL_OK = "https://us-central1-x.cloudfunctions.net/p__graphql__request__api"
const hasIos = existsSync(path.join(root, "ios/App/Config"))
const hasAndroid = existsSync(path.join(root, "android/app"))

function project({ ios = true, android = true } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "app-config-"))
    if (ios) mkdirSync(path.join(dir, "ios/App/Config"), { recursive: true })
    if (android) mkdirSync(path.join(dir, "android/app"), { recursive: true })
    return dir
}

test("writes one overlay per shipped phone app, with the same values", () => {
    const dir = project()
    try {
        const written = writeAppConfig(dir, { graphqlUrl: URL_OK, webOrigin: "https://app.example" })
        assert.deepEqual(written, [IOS_LOCAL_CONFIG, ANDROID_LOCAL_CONFIG])
        const plist = readFileSync(path.join(dir, IOS_LOCAL_CONFIG), "utf8")
        assert.match(plist, new RegExp(`<key>GRAPHQL_URL</key>\\s*<string>${URL_OK}</string>`))
        assert.match(plist, /<key>WEB_ORIGIN<\/key>\s*<string>https:\/\/app\.example<\/string>/)
        const properties = readFileSync(path.join(dir, ANDROID_LOCAL_CONFIG), "utf8")
        assert.match(properties, new RegExp(`^GRAPHQL_URL=${URL_OK}$`, "m"))
        assert.match(properties, /^WEB_ORIGIN=https:\/\/app\.example$/m)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

// Rideshare rehearsal, 22 Dec 2026: the agent listed password first in
// repobot.deploy.json authMethods; the web and the server followed, but both
// phone apps still opened on the email-code form (the committed config files
// say email-code first), so the checker found no password field.
test("carries repobot.deploy.json authMethods, in order, into both overlays", () => {
    const dir = project()
    try {
        writeFileSync(
            path.join(dir, "repobot.deploy.json"),
            JSON.stringify({ authMethods: ["password", "email-code", "anonymous"] }),
        )
        writeAppConfig(dir, { graphqlUrl: URL_OK })
        assert.match(
            readFileSync(path.join(dir, IOS_LOCAL_CONFIG), "utf8"),
            /<key>AUTH_METHODS<\/key>\s*<string>password,email-code,anonymous<\/string>/,
        )
        assert.match(
            readFileSync(path.join(dir, ANDROID_LOCAL_CONFIG), "utf8"),
            /^AUTH_METHODS=password,email-code,anonymous$/m,
        )
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test("no deploy manifest or no list: no AUTH_METHODS, the committed config applies", () => {
    const dir = project()
    try {
        assert.equal(authMethodsFromDeployManifest(dir), "")
        writeFileSync(path.join(dir, "repobot.deploy.json"), JSON.stringify({ capabilities: [] }))
        assert.equal(authMethodsFromDeployManifest(dir), "")
        writeAppConfig(dir, { graphqlUrl: URL_OK })
        assert.doesNotMatch(readFileSync(path.join(dir, IOS_LOCAL_CONFIG), "utf8"), /AUTH_METHODS/)
        assert.doesNotMatch(readFileSync(path.join(dir, ANDROID_LOCAL_CONFIG), "utf8"), /AUTH_METHODS/)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test("skips a platform whose folder was removed, and empty values", () => {
    const dir = project({ ios: false })
    try {
        assert.deepEqual(writeAppConfig(dir, { graphqlUrl: URL_OK }), [ANDROID_LOCAL_CONFIG])
        assert.doesNotMatch(readFileSync(path.join(dir, ANDROID_LOCAL_CONFIG), "utf8"), /WEB_ORIGIN/)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test("refuses an address that is not the deployed GraphQL function", () => {
    const dir = project()
    try {
        assert.throws(() => writeAppConfig(dir, { graphqlUrl: "not a url" }), /not a URL/)
        assert.throws(
            () => writeAppConfig(dir, { graphqlUrl: "https://app.example/graphql" }),
            /graphql__request__api/,
        )
        assert.equal(existsSync(path.join(dir, IOS_LOCAL_CONFIG)), false)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test("the command line form the CLI runs prints the files as JSON", () => {
    const dir = project()
    const log = console.log
    let printed = ""
    console.log = (line) => (printed += line)
    try {
        main(["--graphql-url", URL_OK, "--web-origin", "https://app.example", "--json"], dir)
    } finally {
        console.log = log
        rmSync(dir, { recursive: true, force: true })
    }
    assert.deepEqual(JSON.parse(printed), {
        graphqlUrl: URL_OK,
        webOrigin: "https://app.example",
        written: [IOS_LOCAL_CONFIG, ANDROID_LOCAL_CONFIG],
    })
})

test("picks development out of `spaceboy envs --json`", () => {
    const picked = pickDevelopmentEnv({
        environments: [
            { name: "production", target: "PRODUCTION", graphqlUrl: "https://prod/x__graphql__request__api" },
            {
                name: "development",
                target: "DEVELOPMENT",
                graphqlUrl: URL_OK,
                siteUrl: "https://dev.example",
            },
        ],
    })
    assert.deepEqual(picked, { graphqlUrl: URL_OK, webOrigin: "https://dev.example" })
    assert.throws(() => pickDevelopmentEnv([]), /spaceboy push/)
})

test("properties values escape backslashes", () => {
    assert.match(renderLocalProperties({ A: "x\\y" }), /^A=x\\\\y$/m)
})

test("the overlays are git-ignored", () => {
    const ignored = read(".gitignore")
    assert.match(ignored, /^ios\/App\/Config\/Config\.local\.plist$/m)
    assert.match(ignored, /^android\/app\/src\/developmentDebug\/assets\/config\.local\.properties$/m)
})

test(
    "guard: the iOS app checks its config before compiling anything",
    { skip: hasIos ? false : "no ios/ app" },
    () => {
        const pbxproj = read("ios/App.xcodeproj/project.pbxproj")
        const phases =
            /AA5000010000000000000001 \/\* AppIOS \*\/ = \{[\s\S]*?buildPhases = \(\s*([^)]*)\)/.exec(
                pbxproj,
            )[1]
        assert.match(
            phases.trim().split("\n")[0],
            /Check App Config/,
            "Check App Config must be the first build phase",
        )
        assert.match(pbxproj, /check-app-config\.sh/)
    },
)

test(
    "guard: Android checks its config before every non-sandbox build",
    { skip: hasAndroid ? false : "no android/ app" },
    () => {
        const build = read("android/app/build.gradle.kts")
        assert.match(build, /abstract class CheckAppConfigTask/)
        assert.match(build, /src\/\$\{variant\.name\}\/assets\/config\.local\.properties/)
        assert.match(build, /"pre\$\{capitalized\}Build"/)
    },
)

// The iOS phase's logic, run as Xcode runs it (PlistBuddy: macOS only).
const plistBuddy = existsSync("/usr/libexec/PlistBuddy")
test(
    "ios/check-app-config.sh: empty fails with the command, overlay or stamp passes",
    {
        skip: hasIos && plistBuddy ? false : "needs ios/ and macOS PlistBuddy",
    },
    () => {
        const dir = mkdtempSync(path.join(tmpdir(), "app-config-ios-"))
        try {
            cpSync(path.join(root, "ios/App/Config"), path.join(dir, "ios/App/Config"), { recursive: true })
            rmSync(path.join(dir, IOS_LOCAL_CONFIG), { force: true })
            const run = (env) =>
                spawnSync("/bin/sh", [path.join(root, "ios/check-app-config.sh")], {
                    encoding: "utf8",
                    env: { PATH: process.env.PATH, SRCROOT: path.join(dir, "ios"), ...env },
                })
            const debugDev = { FLAVOR: "dev", SWIFT_ACTIVE_COMPILATION_CONDITIONS: "DEBUG " }

            const empty = run(debugDev)
            assert.equal(empty.status, 1)
            assert.match(empty.stdout, /^error: .*GRAPHQL_URL is empty.*spaceboy app config/m)

            assert.equal(run({ FLAVOR: "sandbox" }).status, 0)
            writeFileSync(path.join(dir, "repobot.deploy.json"), '{ "clientOnly": true }')
            assert.equal(run(debugDev).status, 0, "client-only projects build with an empty config")
            rmSync(path.join(dir, "repobot.deploy.json"))

            writeAppConfig(dir, { graphqlUrl: URL_OK })
            const plain = run(debugDev)
            assert.equal(plain.status, 0, plain.stdout)
            assert.match(plain.stdout, new RegExp(URL_OK))
            // Release builds never read the overlay: only the pipeline's stamp counts.
            assert.equal(run({ FLAVOR: "dev", SWIFT_ACTIVE_COMPILATION_CONDITIONS: "" }).status, 1)

            rmSync(path.join(dir, IOS_LOCAL_CONFIG))
            const stamp = spawnSync(
                "python3",
                [
                    path.join(root, "scripts/lib/stamp-ios-config.py"),
                    path.join(dir, "ios/App/Config/Config.dev.plist"),
                ],
                {
                    cwd: dir,
                    encoding: "utf8",
                    env: { ...process.env, APP_NAME: "CI", GRAPHQL_URL: URL_OK },
                },
            )
            assert.equal(stamp.status, 0, stamp.stderr)
            assert.equal(run({ FLAVOR: "dev", SWIFT_ACTIVE_COMPILATION_CONDITIONS: "" }).status, 0)
            assert.equal(run(debugDev).status, 0)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    },
)
