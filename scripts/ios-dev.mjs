// Set SPACEBOY_CLI to run the CLI another way (e.g. "npx -y @spaceboy-ai/cli@0.11.1").
// Development helpers for the iOS app. Both subcommands target the
// DEVELOPMENT environment and never touch a committed file.
//
//   npm run ios:config                      writes ios/App/Config/Config.local.plist
//       (git-ignored) from `spaceboy envs --json`: GRAPHQL_URL and WEB_ORIGIN.
//       The Development scheme's DEBUG builds read it over the empty values in
//       Config.dev.plist, so pointing the app at development leaves the tree
//       clean. Pass --graphql-url <url> [--web-origin <url>] to skip the CLI.
//   npm run ios:signin -- --email name@example.com
//       signs the app in on the booted simulator without the sign-in screen or
//       the "Open in app?" dialog: mints a development test session
//       (`spaceboy app signin --send-code`) and launches the installed app with
//       -SpaceboyTestSession (App/Auth/DevSessionInjector.swift, DEBUG only).
//       Options: --device <udid|booted> --bundle-id <id> --project <id> --print (show the
//       launch command, run nothing). --mac-app <path/to/BaseApp.app> signs in a Mac
//       Catalyst build instead (opens it with the same argument).
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const localPlistPath = path.join(root, "ios/App/Config/Config.local.plist")
export const DEFAULT_BUNDLE_ID = "base-app-dev"
export const DEFAULT_EMAIL = "ios-dev@example.com"

function xmlEscape(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

export function renderLocalPlist(values) {
    const entries = Object.entries(values)
        .filter(([, value]) => typeof value === "string" && value !== "")
        .map(([key, value]) => `  <key>${xmlEscape(key)}</key>\n  <string>${xmlEscape(value)}</string>`)
        .join("\n")
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <!-- Written by \`npm run ios:config\`; git-ignored; DEBUG builds of the dev flavor only. -->
${entries}
</dict>
</plist>
`
}

/** Picks the development environment out of `spaceboy envs --json` output. */
export function pickDevelopmentEnv(parsed) {
    const list = Array.isArray(parsed) ? parsed : (parsed?.environments ?? parsed?.envs ?? [])
    const isDev = (env) =>
        /^dev/i.test(String(env.target ?? env.mode ?? "")) || /^dev/i.test(String(env.name ?? ""))
    const env = list.find((candidate) => isDev(candidate) && candidate.graphqlUrl)
    if (!env) {
        throw new Error(
            "`spaceboy envs --json` has no development environment with a graphqlUrl. CLI 0.11.0 and older do not print it: upgrade the CLI (0.11.1 or newer) or pass --graphql-url <url> (the graphqlUrl that `spaceboy app signin --json` prints). If the CLI is current, deploy development first (spaceboy push).",
        )
    }
    return { graphqlUrl: env.graphqlUrl, authUrl: env.authUrl, webOrigin: env.siteUrl ?? env.url ?? "" }
}

/** The JSON the app's -SpaceboyTestSession launch argument takes. */
export function buildSessionArgument(cliSession, now = Date.now()) {
    const accessToken = cliSession.accessToken ?? cliSession.access_token
    if (!accessToken) throw new Error("The test session has no accessToken.")
    const expiresIn = cliSession.expiresInSeconds ?? cliSession.expiresIn ?? cliSession.expires_in ?? 3600
    return JSON.stringify({
        accessToken,
        ...((cliSession.refreshToken ?? cliSession.refresh_token)
            ? { refreshToken: cliSession.refreshToken ?? cliSession.refresh_token }
            : {}),
        expiresIn: Number(expiresIn) || 3600,
        ...(cliSession.email ? { email: cliSession.email } : {}),
    })
}

export function launchCommand({ device = "booted", bundleId = DEFAULT_BUNDLE_ID, sessionArgument, macApp }) {
    if (macApp) {
        // Mac Catalyst build: open a new instance of the .app with the same argument.
        return ["open", ["-n", macApp, "--args", "-SpaceboyTestSession", sessionArgument]]
    }
    return [
        "xcrun",
        [
            "simctl",
            "launch",
            "--terminate-running-process",
            device,
            bundleId,
            "-SpaceboyTestSession",
            sessionArgument,
        ],
    ]
}

function option(args, name) {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
}

// SPACEBOY_CLI overrides the command, e.g. "npx -y @spaceboy-ai/cli@0.11.1".
function spaceboy(cliArgs, rest) {
    const project = option(rest, "--project")
    const [command, ...prefix] = (process.env.SPACEBOY_CLI || "spaceboy").split(/\s+/)
    return run(command, [...prefix, ...cliArgs, ...(project ? ["--project", project] : [])])
}

function run(command, commandArgs) {
    const result = spawnSync(command, commandArgs, { encoding: "utf8" })
    if (result.error) throw new Error(`${command}: ${result.error.message}`)
    if (result.status !== 0)
        throw new Error(
            `${command} ${commandArgs.slice(0, 2).join(" ")} failed: ${(result.stderr || result.stdout).trim()}`,
        )
    return result.stdout
}

export function main(args) {
    const [command, ...rest] = args
    if (command === "config") {
        let target
        const explicit = option(rest, "--graphql-url")
        if (explicit) {
            target = { graphqlUrl: explicit, webOrigin: option(rest, "--web-origin") ?? "" }
        } else {
            target = pickDevelopmentEnv(JSON.parse(spaceboy(["envs", "--json"], rest)))
        }
        writeFileSync(
            localPlistPath,
            renderLocalPlist({ GRAPHQL_URL: target.graphqlUrl, WEB_ORIGIN: target.webOrigin }),
        )
        console.log(
            `Wrote ${path.relative(root, localPlistPath)} (git-ignored): the dev app now talks to ${target.graphqlUrl}`,
        )
        return
    }
    if (command === "signin") {
        const email = option(rest, "--email") ?? DEFAULT_EMAIL
        if (!/^[^@\s]+@example\.com$/i.test(email)) {
            throw new Error(
                "Use a reserved test address (name@example.com): development mails nothing and keeps the code in the test inbox.",
            )
        }
        const session = JSON.parse(
            spaceboy(["app", "signin", "--email", email, "--send-code", "--json"], rest),
        )
        const [cmd, cmdArgs] = launchCommand({
            device: option(rest, "--device"),
            bundleId: option(rest, "--bundle-id"),
            macApp: option(rest, "--mac-app"),
            sessionArgument: buildSessionArgument({ email, ...session }),
        })
        if (rest.includes("--print")) {
            console.log([cmd, ...cmdArgs.slice(0, -1), "<session>"].join(" "))
            return
        }
        process.stdout.write(run(cmd, cmdArgs))
        return
    }
    throw new Error(
        "Usage: ios-dev.mjs config [--graphql-url <url>] | signin [--email name@example.com] [--device <udid> | --mac-app <path>]",
    )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main(process.argv.slice(2))
    } catch (error) {
        console.error(error.message)
        process.exit(1)
    }
}
