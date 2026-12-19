#!/usr/bin/env node
// Renames the starter's iPhone and Android apps in place: the name under the
// icon, the bundle id / applicationId and the Xcode scheme, in one step.
// Use it instead of replacing ios/ or android/ when a product (or a task)
// wants its own name or scheme, e.g. `xcodebuild -scheme RunClub`.
//
//   node scripts/rename-app.mjs "Run Club"                  scheme RunClub, id com.spaceboy.runclub
//   node scripts/rename-app.mjs "Run Club" --scheme RunClub --bundle-id club.run.app
//   options: --json (print the result as JSON), --dry-run (change nothing)
//
// `spaceboy app rename <Name>` (and `spaceboy start --app-name <Name>`) run
// this script and commit the result. Each platform keeps its identity in one
// file, so a rename never has to find every copy of a name:
//   ios/Project.xcconfig       APP_DISPLAY_NAME, APP_BUNDLE_ID, APP_SCHEME
//                              (+ the scheme file in App.xcodeproj/xcshareddata/xcschemes)
//   android/gradle.properties  spaceboy.appName, spaceboy.displayName, spaceboy.applicationId
// The project file stays ios/App.xcodeproj and the Kotlin package stays
// com.baseapp.android (code identity, never shown to anyone). Device builds
// by Spaceboy still sign with the environment's own bundle id.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export const XCCONFIG = "ios/Project.xcconfig"
export const SCHEMES_DIR = "ios/App.xcodeproj/xcshareddata/xcschemes"
export const GRADLE_PROPERTIES = "android/gradle.properties"
/** The scheme a project has before any rename (and the fallback when APP_SCHEME is unset). */
export const DEFAULT_SCHEME = "Development"
/** Schemes the kernel keeps under their own names: the local-emulator and the release flavor. */
const FIXED_SCHEMES = new Set(["Sandbox", "Production"])

/** "Run Club" -> "RunClub"; ASCII letters and digits only, starting with a letter. */
export function schemeFromName(name) {
    const ascii = name.normalize("NFKD").replace(/[\u0300-\u036f'\u2019]/g, "")
    const words = ascii.split(/[^A-Za-z0-9]+/).filter(Boolean)
    const joined = words.map((word) => word[0].toUpperCase() + word.slice(1)).join("")
    return /^[A-Za-z]/.test(joined) ? joined : `App${joined}`
}

/** "RunClub" -> "com.spaceboy.runclub": valid as an iOS bundle id and an Android applicationId. */
export function bundleIdFromScheme(scheme) {
    return `com.spaceboy.${scheme.toLowerCase()}`
}

/** Throws with a one-line reason when the inputs cannot be written safely. */
export function validate({ name, scheme, bundleId }) {
    if (typeof name !== "string" || name.trim() === "" || name.length > 60) {
        throw new Error("The app name must be 1 to 60 characters.")
    }
    // xcconfig reads `//` as a comment and `$(` as a variable; quotes and
    // backslashes would need escaping in three file formats.
    if (/[\u0000-\u001f\u007f"\\$`;=<>&@?]|\/\//.test(name)) {
        throw new Error(
            `The app name "${name}" has a character the project files cannot hold (", \\, $, \`, ;, =, <, >, &, @, ?, // or a control character).`,
        )
    }
    if (!/^[A-Za-z][A-Za-z0-9]{0,59}$/.test(scheme)) {
        throw new Error(
            `The scheme "${scheme}" must be letters and digits, starting with a letter (e.g. RunClub).`,
        )
    }
    if (FIXED_SCHEMES.has(scheme)) {
        throw new Error(
            `The scheme "${scheme}" is taken by the kernel's own ${scheme} scheme; pick another name.`,
        )
    }
    // The intersection of Apple's (letters, digits, '-', '.') and Android's
    // (segments of letters, digits, '_' starting with a letter) rules.
    if (!/^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)+$/.test(bundleId) || bundleId.length > 155) {
        throw new Error(
            `The bundle id "${bundleId}" must be dot-separated segments of letters and digits, each starting with a letter (e.g. com.example.runclub).`,
        )
    }
}

/** Sets `KEY = value` in an xcconfig (replacing the line, or appending it). */
export function setXcconfig(text, key, value) {
    const line = `${key} = ${value}`
    const pattern = new RegExp(`^${key}[ \\t]*=.*$`, "m")
    if (pattern.test(text)) {
        return text.replace(pattern, line)
    }
    return `${text.replace(/\n*$/, "\n")}${line}\n`
}

export function readXcconfig(text, key) {
    const match = new RegExp(`^${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`, "m").exec(text)
    return match ? match[1] : undefined
}

/** A .properties value: ISO-8859-1 with \uXXXX escapes, leading spaces kept. */
function propertiesValue(value) {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/^ /, "\\ ")
        .replace(/[^\u0020-\u007e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

export function setProperty(text, key, value) {
    const line = `${key}=${propertiesValue(value)}`
    const pattern = new RegExp(`^${key.replace(/\./g, "\\.")}[ \\t]*[=:].*$`, "m")
    if (pattern.test(text)) {
        return text.replace(pattern, line)
    }
    return `${text.replace(/\n*$/, "\n")}${line}\n`
}

/**
 * Renames the apps under `root`. Returns what it did; changes nothing with
 * dryRun. Throws (changing nothing) when the inputs are invalid or neither
 * app is present.
 */
export function renameApp({ root = defaultRoot, name, scheme, bundleId, dryRun = false }) {
    const displayName = name?.trim()
    const appScheme = scheme ?? schemeFromName(displayName ?? "")
    const id = bundleId ?? bundleIdFromScheme(appScheme)
    validate({ name: displayName, scheme: appScheme, bundleId: id })

    const changed = []
    const writes = []
    const renames = []
    const result = { displayName, scheme: appScheme, bundleId: id, ios: null, android: null, changed }

    const xcconfigPath = path.join(root, XCCONFIG)
    if (existsSync(xcconfigPath)) {
        const before = readFileSync(xcconfigPath, "utf8")
        const oldScheme = readXcconfig(before, "APP_SCHEME") ?? DEFAULT_SCHEME
        let after = setXcconfig(before, "APP_DISPLAY_NAME", displayName)
        after = setXcconfig(after, "APP_BUNDLE_ID", id)
        after = setXcconfig(after, "APP_SCHEME", appScheme)
        const schemesDir = path.join(root, SCHEMES_DIR)
        const from = path.join(schemesDir, `${oldScheme}.xcscheme`)
        const to = path.join(schemesDir, `${appScheme}.xcscheme`)
        if (oldScheme !== appScheme) {
            if (existsSync(to)) {
                throw new Error(`${path.relative(root, to)} already exists; pick another scheme name.`)
            }
            if (!existsSync(from)) {
                throw new Error(
                    `${path.relative(root, from)} is missing (APP_SCHEME in ${XCCONFIG} names it); restore it from git before renaming.`,
                )
            }
            renames.push([from, to])
            changed.push(path.relative(root, from), path.relative(root, to))
        } else if (!existsSync(to)) {
            throw new Error(`${path.relative(root, to)} is missing; restore it from git before renaming.`)
        }
        if (after !== before) {
            writes.push([xcconfigPath, after])
            changed.push(XCCONFIG)
        }
        result.ios = {
            displayName,
            bundleId: id,
            scheme: appScheme,
            build: `xcodebuild -project ios/App.xcodeproj -scheme ${appScheme} -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`,
        }
    }

    const gradlePath = path.join(root, GRADLE_PROPERTIES)
    if (existsSync(gradlePath)) {
        const before = readFileSync(gradlePath, "utf8")
        let after = setProperty(before, "spaceboy.appName", appScheme)
        after = setProperty(after, "spaceboy.displayName", displayName)
        after = setProperty(after, "spaceboy.applicationId", id)
        if (after !== before) {
            writes.push([gradlePath, after])
            changed.push(GRADLE_PROPERTIES)
        }
        result.android = {
            displayName,
            applicationId: id,
            projectName: appScheme,
            build: "cd android && ./gradlew assembleDebug",
        }
    }

    if (result.ios === null && result.android === null) {
        throw new Error(
            `Neither ${XCCONFIG} nor ${GRADLE_PROPERTIES} exists: this checkout has no starter phone apps to rename.`,
        )
    }
    if (!dryRun) {
        for (const [from, to] of renames) {
            renameSync(from, to)
        }
        for (const [file, text] of writes) {
            writeFileSync(file, text)
        }
    }
    return result
}

function parseArgs(argv) {
    const options = { json: false, dryRun: false }
    const positional = []
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === "--json") options.json = true
        else if (arg === "--dry-run") options.dryRun = true
        else if (arg === "--scheme") options.scheme = argv[++index]
        else if (arg === "--bundle-id") options.bundleId = argv[++index]
        else if (arg === "--help" || arg === "-h") options.help = true
        else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}.`)
        else positional.push(arg)
    }
    options.name = positional.join(" ")
    return options
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
    let options
    try {
        options = parseArgs(process.argv.slice(2))
        if (options.help || options.name === "") {
            process.stdout.write(
                'Usage: node scripts/rename-app.mjs "<App Name>" [--scheme <Scheme>] [--bundle-id <id>] [--json] [--dry-run]\n',
            )
            process.exit(options.help ? 0 : 2)
        }
        const result = renameApp(options)
        if (options.json) {
            process.stdout.write(`${JSON.stringify({ ...result, dryRun: options.dryRun }, null, 2)}\n`)
        } else {
            process.stdout.write(
                `${options.dryRun ? "Would rename" : "Renamed"} the apps to "${result.displayName}" (scheme ${result.scheme}, id ${result.bundleId}).\n` +
                    (result.ios ? `  iOS:     ${result.ios.build}\n` : "") +
                    (result.android ? `  Android: ${result.android.build}\n` : ""),
            )
        }
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
        process.exit(options === undefined ? 2 : 1)
    }
}
