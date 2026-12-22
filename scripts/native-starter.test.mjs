// The starter phone apps: renamed in place, built with plain commands.
//
// Agents twice deleted ios/ and android/ and wrote their own apps
// because a task wanted its own scheme (`xcodebuild -scheme RecClub`) and the
// starter had no supported way to get one (practice runs, 17 Dec 2026). The
// rename tests below cover scripts/rename-app.mjs; the guard tests pin the
// shape that makes a rename one step and a build one plain command:
//   - each platform keeps its identity in one file (Project.xcconfig,
//     gradle.properties), so the rename never misses a copy of a name;
//   - ios/ holds exactly one Xcode project, so `xcodebuild` finds it;
//   - Swift packages are pinned, so the first build resolves without a step;
//   - `./gradlew assembleDebug` builds one flavor, not three;
//   - AGENTS.md says to rename, not replace, and names the build commands.
import assert from "node:assert/strict"
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
    bundleIdFromScheme,
    GRADLE_PROPERTIES,
    readXcconfig,
    renameApp,
    SCHEMES_DIR,
    schemeFromName,
    XCCONFIG,
} from "./rename-app.mjs"
import { isKernel } from "./lib/kernel-only.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (relative) => readFileSync(path.join(root, relative), "utf8")

/** A scratch copy of just the files the rename touches. */
function scratch() {
    const dir = mkdtempSync(path.join(tmpdir(), "rename-app-"))
    for (const relative of [XCCONFIG, SCHEMES_DIR, GRADLE_PROPERTIES]) {
        cpSync(path.join(root, relative), path.join(dir, relative), { recursive: true })
    }
    return dir
}

// A project without one of the apps (removed on purpose) skips that app's checks.
const hasIos = existsSync(path.join(root, XCCONFIG))
const hasAndroid = existsSync(path.join(root, GRADLE_PROPERTIES))
const ios = { skip: hasIos ? false : "no ios/ app in this checkout" }
const android = { skip: hasAndroid ? false : "no android/ app in this checkout" }
const both = { skip: hasIos && hasAndroid ? false : "this checkout lacks a starter phone app" }

const schemesIn = (dir) =>
    readdirSync(path.join(dir, SCHEMES_DIR))
        .filter((name) => name.endsWith(".xcscheme"))
        .sort()

test("derives a scheme and a bundle id from a display name", () => {
    assert.equal(schemeFromName("Rec Club"), "RecClub")
    assert.equal(schemeFromName("QuoteApp"), "QuoteApp")
    assert.equal(schemeFromName("café olé!"), "CafeOle")
    assert.equal(schemeFromName("2048 game"), "App2048Game")
    assert.equal(schemeFromName("Bob's Runs"), "BobsRuns")
    assert.equal(bundleIdFromScheme("RecClub"), "com.spaceboy.recclub")
})

test("renames name, bundle id and scheme on both platforms in one step", both, () => {
    const dir = scratch()
    try {
        const result = renameApp({ root: dir, name: "Rec Club" })
        assert.equal(result.scheme, "RecClub")
        assert.equal(result.bundleId, "com.spaceboy.recclub")
        const xcconfig = readFileSync(path.join(dir, XCCONFIG), "utf8")
        assert.equal(readXcconfig(xcconfig, "APP_DISPLAY_NAME"), "Rec Club")
        assert.equal(readXcconfig(xcconfig, "APP_BUNDLE_ID"), "com.spaceboy.recclub")
        assert.equal(readXcconfig(xcconfig, "APP_SCHEME"), "RecClub")
        assert.deepEqual(schemesIn(dir), ["Production.xcscheme", "RecClub.xcscheme", "Sandbox.xcscheme"])
        const gradle = readFileSync(path.join(dir, GRADLE_PROPERTIES), "utf8")
        assert.match(gradle, /^spaceboy\.appName=RecClub$/m)
        assert.match(gradle, /^spaceboy\.displayName=Rec Club$/m)
        assert.match(gradle, /^spaceboy\.applicationId=com\.spaceboy\.recclub$/m)
        assert.match(result.ios.build, /-project ios\/App\.xcodeproj -scheme RecClub /)
        assert.equal(result.android.build, "cd android && ./gradlew assembleDebug")

        // Again: nothing changes. Then a second rename moves the scheme on.
        assert.deepEqual(renameApp({ root: dir, name: "Rec Club" }).changed, [])
        renameApp({
            root: dir,
            name: "Prompt Drop",
            scheme: "QuoteApp",
            bundleId: "com.example.quoteapp",
        })
        assert.deepEqual(schemesIn(dir), ["Production.xcscheme", "QuoteApp.xcscheme", "Sandbox.xcscheme"])
        assert.equal(
            readXcconfig(readFileSync(path.join(dir, XCCONFIG), "utf8"), "APP_BUNDLE_ID"),
            "com.example.quoteapp",
        )
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test("refuses names the project files cannot hold, changing nothing", both, () => {
    const dir = scratch()
    try {
        const before = readFileSync(path.join(dir, XCCONFIG), "utf8")
        assert.throws(() => renameApp({ root: dir, name: 'Run "Club"' }), /character/)
        assert.throws(() => renameApp({ root: dir, name: "Run // Club" }), /character/)
        assert.throws(() => renameApp({ root: dir, name: "Rec Club", scheme: "Sandbox" }), /taken/)
        assert.throws(() => renameApp({ root: dir, name: "Rec Club", bundleId: "rec-club" }), /bundle id/)
        assert.equal(readFileSync(path.join(dir, XCCONFIG), "utf8"), before)
        assert.deepEqual(schemesIn(dir), ["Development.xcscheme", "Production.xcscheme", "Sandbox.xcscheme"])
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test("keeps non-ASCII names readable by Gradle (properties escapes)", both, () => {
    const dir = scratch()
    try {
        renameApp({ root: dir, name: "Café Club" })
        assert.match(
            readFileSync(path.join(dir, GRADLE_PROPERTIES), "utf8"),
            /^spaceboy\.displayName=Caf\\u00e9 Club$/m,
        )
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

// ---- Guards: the shape that keeps a rename one step and a build one command.

test("guard: the iOS identity lives only in Project.xcconfig", ios, () => {
    const pbxproj = read("ios/App.xcodeproj/project.pbxproj")
    const ids = [...pbxproj.matchAll(/^\s+PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;/gm)].map(
        (match) => match[1],
    )
    assert.ok(ids.length > 0)
    for (const id of ids) {
        assert.match(
            id,
            /^\$\(APP_BUNDLE_ID\)/,
            `a literal bundle id in project.pbxproj (${id}) would not follow a rename; derive it from $(APP_BUNDLE_ID)`,
        )
    }
    // Every project-level configuration reads the xcconfig.
    const projectConfigs =
        pbxproj.match(/baseConfigurationReference = [A-F0-9]+ \/\* Project\.xcconfig \*\//g) ?? []
    const configNames = new Set(
        [...pbxproj.matchAll(/name = "([^"]+\((?:Debug|Release)\))";/g)].map((match) => match[1]),
    )
    assert.equal(
        projectConfigs.length,
        configNames.size,
        "every build configuration must be based on Project.xcconfig",
    )
    assert.match(
        read("ios/App/Info.plist"),
        /<key>CFBundleDisplayName<\/key>\s*<string>\$\(APP_DISPLAY_NAME\)<\/string>/,
    )
    const xcconfig = read(XCCONFIG)
    for (const key of ["APP_DISPLAY_NAME", "APP_BUNDLE_ID", "APP_SCHEME"]) {
        assert.ok(readXcconfig(xcconfig, key), `${XCCONFIG} must set ${key}`)
    }
    // The scheme files are the named Development scheme plus the two fixed ones.
    const scheme = readXcconfig(xcconfig, "APP_SCHEME")
    assert.deepEqual(
        schemesIn(root),
        [`${scheme}.xcscheme`, "Production.xcscheme", "Sandbox.xcscheme"].sort(),
    )
    // The TestFlight lane follows the renamed scheme.
    const fastfile = read("ios/fastlane/Fastfile")
    assert.doesNotMatch(fastfile, /scheme: "Development"/)
    assert.match(fastfile, /scheme: development_scheme/)
})

test("guard: the Android identity lives only in gradle.properties", android, () => {
    const gradle = read(GRADLE_PROPERTIES)
    for (const key of ["spaceboy.appName", "spaceboy.displayName", "spaceboy.applicationId"]) {
        assert.match(
            gradle,
            new RegExp(`^${key.replace(/\./g, "\\.")}=.+$`, "m"),
            `${GRADLE_PROPERTIES} must set ${key}`,
        )
    }
    assert.match(
        read("android/settings.gradle.kts"),
        /rootProject\.name = providers\.gradleProperty\("spaceboy\.appName"\)/,
    )
    const build = read("android/app/build.gradle.kts")
    assert.match(build, /applicationId = applicationIdOverride \?: baseApplicationId/)
    assert.doesNotMatch(
        build,
        /resValue\("string", "app_name", displayNameOverride \?: "[^$]/,
        "app_name must come from spaceboy.displayName",
    )
})

test("guard: ios/ holds one Xcode project, so plain xcodebuild finds it", ios, () => {
    const containers = []
    const walk = (dir, depth) => {
        if (depth > 3) return
        for (const name of readdirSync(dir)) {
            const full = path.join(dir, name)
            if (name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace"))
                containers.push(path.relative(root, full))
            else if (!name.startsWith(".") && name !== "build" && statSync(full).isDirectory())
                walk(full, depth + 1)
        }
    }
    walk(path.join(root, "ios"), 0)
    assert.deepEqual(containers, ["ios/App.xcodeproj"])
})

test("guard: Swift packages are pinned, so the first build needs no resolve step", ios, () => {
    const pbxproj = read("ios/App.xcodeproj/project.pbxproj")
    const remotes = [...pbxproj.matchAll(/repositoryURL = "([^"]+)"/g)].map((match) => match[1])
    const resolvedPath = "ios/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved"
    if (remotes.length === 0) return
    assert.ok(existsSync(path.join(root, resolvedPath)), `${resolvedPath} must be committed`)
    const pins = JSON.parse(read(resolvedPath)).pins.map((pin) => pin.location)
    for (const url of remotes) assert.ok(pins.includes(url), `${url} has no pin in Package.resolved`)
})

// The starter's native dependencies, exactly. Every one is downloaded and
// compiled (iOS) or dexed (Android) by each cold build (the thin-starter
// dependency diet, Dec 2026: apollo-ios alone was 38 s of a 65 s cold iOS
// build; Apollo Kotlin's plugin, codegen and runtime went the same way), so
// adding one is a
// deliberate change to this list, made with a cold build timed before and
// after. Kernel only: a project chooses its own dependencies.
const kernelOnly = (base) => ({
    skip: base.skip || (isKernel(root) ? false : "kernel only: a project chooses its own dependencies"),
})
const ALLOWED_SWIFT_PACKAGES = []
const ALLOWED_ANDROID_LIBRARIES = [
    "androidx.activity.compose",
    "androidx.compose.bom",
    "androidx.compose.foundation",
    "androidx.compose.material.icons.core",
    "androidx.compose.material3",
    "androidx.compose.ui",
    "androidx.lifecycle.runtime.compose",
    "kotlinx.coroutines.android",
    "kotlinx.serialization.json",
    "okhttp",
]
/**
 * Compiled in only when the project declares the capability, or (MAP) when
 * the app's code calls LiveMap (android/app/build.gradle.kts). osmdroid
 * timed Dec 2026: a cold sandbox build took 25 s without it, 31 to 40 s with.
 */
const ANDROID_LIBRARIES_BY_CAPABILITY = { PUSH: ["firebase.messaging"], MAP: ["osmdroid.android"] }

test("guard: the iOS app depends on no Swift packages beyond the allowed list", kernelOnly(ios), () => {
    const pbxproj = read("ios/App.xcodeproj/project.pbxproj")
    const remotes = [...pbxproj.matchAll(/repositoryURL = "([^"]+)"/g)].map((match) => match[1])
    const locals = [...pbxproj.matchAll(/relativePath = ([^;]+);/g)].map((match) => match[1])
    assert.deepEqual([...remotes, ...locals].sort(), ALLOWED_SWIFT_PACKAGES)
})

test("guard: the Android app's runtime libraries are exactly the allowed list", kernelOnly(android), () => {
    const build = read("android/app/build.gradle.kts")
    const dependencies = build.slice(build.lastIndexOf("\ndependencies {"))
    const runtime = [...dependencies.matchAll(/^\s*implementation\((?:platform\()?libs\.([\w.]+)/gm)].map(
        (m) => m[1],
    )
    const byCapability = Object.values(ANDROID_LIBRARIES_BY_CAPABILITY).flat()
    assert.deepEqual(runtime.filter((name) => !byCapability.includes(name)).sort(), ALLOWED_ANDROID_LIBRARIES)
    // A capability's libraries sit behind its switch, never in the default build.
    assert.match(dependencies, /if \(pushEnabled\) \{\s*implementation\(libs\.firebase\.messaging\)\s*\}/)
    assert.match(dependencies, /if \(mapEnabled\) \{\s*implementation\(libs\.osmdroid\.android\)\s*\}/)
    assert.doesNotMatch(build, /ui\.tooling/, "editor-preview tooling stays out of the starter's builds")
})

test("guard: the Android build applies no plugins beyond the allowed list", kernelOnly(android), () => {
    // A Gradle plugin is downloaded and run by every cold build too (Apollo
    // Kotlin's codegen plugin was one); GraphQL is plain JSON over OkHttp.
    const plugins = (file) =>
        [...read(file).matchAll(/^\s*alias\(libs\.plugins\.([\w.]+)\)/gm)].map((m) => m[1]).sort()
    const allowed = ["android.application", "kotlin.android", "kotlin.compose", "kotlin.serialization"]
    assert.deepEqual(plugins("android/build.gradle.kts"), allowed)
    assert.deepEqual(plugins("android/app/build.gradle.kts"), allowed)
})

test("guard: Debug simulator builds compile for this Mac's architecture only", ios, () => {
    // A generic simulator destination otherwise builds arm64 and x86_64 (twice the work).
    const pbxproj = read("ios/App.xcodeproj/project.pbxproj")
    const debugConfigs = (pbxproj.match(/ONLY_ACTIVE_ARCH = YES;/g) ?? []).length
    const hostOnly = (pbxproj.match(/"ARCHS\[sdk=iphonesimulator\*\]" = "\$\(NATIVE_ARCH_ACTUAL\)";/g) ?? [])
        .length
    assert.ok(debugConfigs > 0)
    assert.equal(hostOnly, debugConfigs)
})

test("guard: ./gradlew assembleDebug builds the development flavor only", android, () => {
    const build = read("android/app/build.gradle.kts")
    assert.match(
        build,
        /tasks\.named\("assembleDebug"\)/,
        "assembleDebug must be narrowed to one flavor (it built all three)",
    )
    assert.match(build, /assembleDevelopmentDebug/)
})

test("guard: AGENTS.md says rename, not replace, and names the build commands", () => {
    const agents = read("AGENTS.md")
    assert.match(agents, /spaceboy app rename/)
    assert.match(agents, /xcodebuild -project ios\/App\.xcodeproj -scheme /)
    assert.match(agents, /\.\/gradlew assembleDebug/)
})
