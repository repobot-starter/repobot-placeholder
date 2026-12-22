// Fails when a committed config file holds a deployed endpoint URL
// (dev-sites, run.app, cloudfunctions.net). Agents copied the development
// GRAPHQL_URL into Config.dev.plist / config.properties so builds "would not
// depend on git-ignored files"; that breaks the moment the environment
// changes. The apps read git-ignored files that `spaceboy push` and
// `spaceboy app config` write on every push and deploy. Swift and Kotlin
// source is scanned too: a hand-rolled phone client hard-codes the URL there.
//
// Run: node scripts/check-committed-endpoints.mjs [repoRoot]

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const ENDPOINT_PATTERN = /[\w.-]*(?:dev-sites\.spaceboy\.ai|\.run\.app|cloudfunctions\.net)\b/
const SCANNED = [
    /^ios\/App\/Config\//,
    /^ios\/App\/.*\.swift$/, // a hand-rolled client's base URL (Kotlin: the kts? pattern below matches .kt)
    /^android\/.*\.(?:properties|xml|json|kts?)$/,
    /^(?:web\/[^/]+\/)?\.env[^/]*$/,
    /^repobot\.[\w.-]+\.json$/,
]
const SKIPPED = [/\.local\./, /(?:^|\/)tests?\//, /\.test\./, /\.md$/, /\/generated\//]

export const INSTRUCTION =
    "Never commit endpoint URLs. Run `spaceboy app config` (it is also written on every push and deploy, and is git-ignored); the apps and the config check read that file. Remove the URL from this file and do not disable the config check."

export function checkCommittedEndpoints(files) {
    const failures = []
    for (const [file, text] of Object.entries(files)) {
        if (!SCANNED.some((re) => re.test(file)) || SKIPPED.some((re) => re.test(file))) continue
        text.split("\n").forEach((line, index) => {
            const match = ENDPOINT_PATTERN.exec(line)
            if (match)
                failures.push(`${file}:${index + 1}: committed endpoint URL "${match[0]}". ${INSTRUCTION}`)
        })
    }
    return failures
}

function main() {
    const repoRoot = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    let names
    try {
        names = execFileSync("git", ["ls-files"], {
            cwd: repoRoot,
            encoding: "utf8",
            maxBuffer: 1 << 28,
        }).split("\n")
    } catch {
        return
    }
    const files = {}
    for (const name of names) {
        if (!name || !SCANNED.some((re) => re.test(name)) || !existsSync(path.join(repoRoot, name))) continue
        files[name] = readFileSync(path.join(repoRoot, name), "utf8")
    }
    const failures = checkCommittedEndpoints(files)
    if (failures.length > 0) {
        console.error("[check-committed-endpoints] FAIL:\n")
        for (const failure of failures) console.error(failure + "\n")
        process.exit(1)
    }
    console.log("[check-committed-endpoints] OK - no endpoint URLs in committed config.")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
