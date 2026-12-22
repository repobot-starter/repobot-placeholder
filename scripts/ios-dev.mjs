// Set SPACEBOY_CLI to run the CLI another way (e.g. "npx -y @spaceboy-ai/cli@0.11.1").
// Development helpers for the iOS app. Both subcommands target the
// DEVELOPMENT environment and never touch a committed file.
//
//   npm run ios:config                      same as `npm run app:config`
//       (scripts/app-config.mjs): writes the git-ignored overlays both phone
//       apps' plain local builds read (iOS Config.local.plist and Android
//       config.local.properties). `spaceboy push` writes them after each
//       development deploy. Pass --graphql-url <url> [--web-origin <url>] to skip the CLI.
//   npm run ios:signin -- --email name@example.com
//       signs the app in on the booted simulator without the sign-in screen or
//       the "Open in app?" dialog: mints a development test session
//       (`spaceboy app signin --send-code`) and launches the installed app with
//       -SpaceboyTestSession (App/Auth/DevSessionInjector.swift, DEBUG only).
//       Options: --device <udid|booted> --bundle-id <id> --project <id> --print (show the
//       launch command, run nothing). --mac-app <path/to/BaseApp.app> signs in a Mac
//       Catalyst build instead (opens it with the same argument).
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { IOS_LOCAL_CONFIG, main as writeAppConfigMain } from "./app-config.mjs"

export { pickDevelopmentEnv, renderLocalPlist } from "./app-config.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const localPlistPath = path.join(root, IOS_LOCAL_CONFIG)
/** The Development build's bundle id: APP_BUNDLE_ID in ios/Project.xcconfig (scripts/rename-app.mjs) plus "-dev". */
export function developmentBundleId(xcconfigPath = path.join(root, "ios/Project.xcconfig")) {
    let base = "base-app"
    try {
        base =
            /^APP_BUNDLE_ID[ \t]*=[ \t]*(\S+)[ \t]*$/m.exec(readFileSync(xcconfigPath, "utf8"))?.[1] ?? base
    } catch {
        // No xcconfig: the kernel default.
    }
    return `${base}-dev`
}
export const DEFAULT_BUNDLE_ID = developmentBundleId()
export const DEFAULT_EMAIL = "ios-dev@example.com"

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
        // One overlay for both phone apps (scripts/app-config.mjs).
        writeAppConfigMain(rest)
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
