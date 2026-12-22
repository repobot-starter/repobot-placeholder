// Points plain local builds of the phone apps at the project's development
// backend. Spaceboy's build pipeline stamps the committed (empty) config files
// itself; a plain `xcodebuild ... -scheme <Scheme>` or `./gradlew assembleDebug`
// on this machine reads these git-ignored overlays instead:
//
//   ios/App/Config/Config.local.plist                          (Development scheme, Debug)
//   android/app/src/developmentDebug/assets/config.local.properties  (assembleDebug)
//
// Both carry the same values (GRAPHQL_URL, WEB_ORIGIN, AUTH_METHODS), from one source:
//   - AUTH_METHODS is repobot.deploy.json authMethods, in order, the list the
//     web build and the auth function get on every deploy; without it a
//     local phone build keeps the committed config files' list, which an
//     edit to repobot.deploy.json never reaches (the first form method there
//     is the sign-in screen's default form);
//   - `spaceboy push` / `spaceboy deploy` write them after every successful
//     development deploy (the CLI runs this script with --graphql-url);
//   - `spaceboy app config` (or `npm run app:config`) writes them on demand,
//     reading the development environment from `spaceboy envs --json`.
// The builds fail with a message naming those commands when the value is
// missing (ios/check-app-config.sh, CheckAppConfigTask in
// android/app/build.gradle.kts), never with an app that crashes at launch.
//
// Usage: node scripts/app-config.mjs [--graphql-url <url> [--web-origin <url>]] [--project <id>] [--json]
// Set SPACEBOY_CLI to run the CLI another way (e.g. "npx -y @spaceboy-ai/cli@latest").
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export const IOS_LOCAL_CONFIG = "ios/App/Config/Config.local.plist"
export const ANDROID_LOCAL_CONFIG = "android/app/src/developmentDebug/assets/config.local.properties"
const GRAPHQL_SUFFIX = "graphql__request__api"

function xmlEscape(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

const nonEmpty = (values) =>
    Object.entries(values).filter(([, value]) => typeof value === "string" && value !== "")

export function renderLocalPlist(values) {
    const entries = nonEmpty(values)
        .map(([key, value]) => `  <key>${xmlEscape(key)}</key>\n  <string>${xmlEscape(value)}</string>`)
        .join("\n")
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <!-- Written by scripts/app-config.mjs (spaceboy push / spaceboy app config); git-ignored; DEBUG builds of the dev flavor only. -->
${entries}
</dict>
</plist>
`
}

/** java.util.Properties text (keys are plain; values escape backslashes and newlines). */
export function renderLocalProperties(values) {
    const escape = (text) => String(text).replace(/\\/g, "\\\\").replace(/\n/g, "\\n")
    const lines = nonEmpty(values).map(([key, value]) => `${key}=${escape(value)}`)
    return `# Written by scripts/app-config.mjs (spaceboy push / spaceboy app config); git-ignored.\n# The development debug build reads it over the empty values in src/development/assets/config.properties.\n${lines.join("\n")}\n`
}

/** Picks the development environment out of `spaceboy envs --json` output. */
export function pickDevelopmentEnv(parsed) {
    const list = Array.isArray(parsed) ? parsed : (parsed?.environments ?? parsed?.envs ?? [])
    const isDev = (env) =>
        /^dev/i.test(String(env.target ?? env.mode ?? "")) || /^dev/i.test(String(env.name ?? ""))
    const env = list.find((candidate) => isDev(candidate) && candidate.graphqlUrl)
    if (!env) {
        throw new Error(
            "`spaceboy envs --json` has no development environment with a graphqlUrl. Deploy development first (spaceboy push), or pass --graphql-url <url> (the GraphQL line `spaceboy push` prints). CLI 0.11.0 and older do not print it: upgrade the CLI.",
        )
    }
    return { graphqlUrl: env.graphqlUrl, webOrigin: env.siteUrl ?? env.url ?? "" }
}

export function validateGraphqlUrl(graphqlUrl) {
    let parsed
    try {
        parsed = new URL(graphqlUrl)
    } catch {
        throw new Error(`--graphql-url ${graphqlUrl} is not a URL.`)
    }
    if (!/^https?:$/.test(parsed.protocol) || !parsed.pathname.replace(/\/$/, "").endsWith(GRAPHQL_SUFFIX)) {
        throw new Error(
            `--graphql-url must be the deployed API's address ending in ${GRAPHQL_SUFFIX} (sign-in and uploads are derived from it); got ${graphqlUrl}.`,
        )
    }
}

/**
 * repobot.deploy.json authMethods as the comma-separated AUTH_METHODS value,
 * order kept, with the same character filter the deployer applies; "" when
 * the file or the list is missing (the committed config files then apply).
 */
export function authMethodsFromDeployManifest(dir) {
    let manifest
    try {
        manifest = JSON.parse(readFileSync(path.join(dir, "repobot.deploy.json"), "utf8"))
    } catch {
        return ""
    }
    const methods = Array.isArray(manifest?.authMethods) ? manifest.authMethods : []
    return methods
        .filter((method) => typeof method === "string")
        .join(",")
        .replace(/[^A-Za-z0-9,_-]/g, "")
}

/**
 * Writes the overlay for each phone app this project ships (a platform whose
 * folder was removed is skipped). Returns the paths written, relative to `dir`.
 */
export function writeAppConfig(dir, { graphqlUrl, webOrigin = "" }) {
    validateGraphqlUrl(graphqlUrl)
    const values = {
        GRAPHQL_URL: graphqlUrl,
        WEB_ORIGIN: webOrigin,
        AUTH_METHODS: authMethodsFromDeployManifest(dir),
    }
    const written = []
    const targets = [
        ["ios/App/Config", IOS_LOCAL_CONFIG, renderLocalPlist],
        ["android/app", ANDROID_LOCAL_CONFIG, renderLocalProperties],
    ]
    for (const [platformDir, relative, render] of targets) {
        if (!existsSync(path.join(dir, platformDir))) continue
        const file = path.join(dir, relative)
        mkdirSync(path.dirname(file), { recursive: true })
        writeFileSync(file, render(values))
        written.push(relative)
    }
    return written
}

function option(args, name) {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
}

function developmentEnvFromCli(args) {
    const project = option(args, "--project")
    const [command, ...prefix] = (process.env.SPACEBOY_CLI || "spaceboy").split(/\s+/)
    const result = spawnSync(
        command,
        [...prefix, "envs", "--json", ...(project ? ["--project", project] : [])],
        {
            cwd: root,
            encoding: "utf8",
        },
    )
    if (result.error) throw new Error(`${command}: ${result.error.message}`)
    if (result.status !== 0)
        throw new Error(`${command} envs --json failed: ${(result.stderr || result.stdout).trim()}`)
    return pickDevelopmentEnv(JSON.parse(result.stdout))
}

export function main(args, dir = root) {
    const explicit = option(args, "--graphql-url")
    const target = explicit
        ? { graphqlUrl: explicit, webOrigin: option(args, "--web-origin") ?? "" }
        : developmentEnvFromCli(args)
    const written = writeAppConfig(dir, target)
    if (args.includes("--json")) {
        console.log(JSON.stringify({ graphqlUrl: target.graphqlUrl, webOrigin: target.webOrigin, written }))
    } else {
        console.log(
            written.length === 0
                ? "No ios/ or android/ app in this project: nothing to write."
                : `Pointed the phone apps at ${target.graphqlUrl} (git-ignored, plain local builds): ${written.join(", ")}`,
        )
    }
    return written
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main(process.argv.slice(2))
    } catch (error) {
        console.error(error.message)
        process.exit(1)
    }
}
