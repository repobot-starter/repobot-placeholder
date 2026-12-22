#!/usr/bin/env node
// Lists every call of the deprecated keyed-topic live API in this project,
// each with its replacement (docs/live.md; the flag liveKeyedTopics in
// scripts/kernel-flags.json says until when they work). Informational: it
// never fails. `npm run check` runs it; `--json` prints the list.

import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** The calls, and what replaces each. Kernel-owned definitions are skipped below. */
export const DEPRECATED = [
    {
        pattern: /\bliveService\.publishData\(/,
        replacement: "a live room: room.publish(<channel>, id, data), or a timed room's step()",
    },
    {
        pattern: /\bliveService\.mintTicket\(/,
        replacement: "live.query / live.room (POST /api/_live/ticket)",
    },
    {
        pattern: /\buseLive\(/,
        replacement: "live.query(path, { on, ids }) for tables, live.room(name, id) for rooms",
    },
    {
        pattern: /\.liveTicket\(|\bliveTicket\s*\(\s*input:/,
        replacement: "live.query / live.room (they ask POST /api/_live/ticket)",
    },
    { pattern: /\bLiveEffect\(/, replacement: "live.query(...).collect / live.room(...).snapshots.collect" },
    {
        pattern: /\.live\(\[LiveTopic\(/,
        replacement: "for try await ... in live.query(...) / live.room(...).snapshots()",
    },
    { pattern: /\bLiveClient\.shared\.follow\(/, replacement: "live.query / live.room" },
]

/** The kernel's own files that define or shim the deprecated API: not call sites. */
const KERNEL_DEFINITIONS = [
    "firebase/functions/src/Services/Live/",
    "firebase/functions/src/Graphql/Resolvers/Live/",
    "firebase/functions/test/",
    "web/core/src/Live/",
    "web/app/src/Live/",
    "web/app/tests/",
    "ios/App/Live/",
    "ios/App/GraphQL/",
    "ios/AppTests/",
    "android/app/src/main/kotlin/com/baseapp/android/live/",
    "android/app/src/main/kotlin/com/baseapp/android/graphql/",
    "android/app/src/test/",
    "Graphql/",
    // The kernel's own wiring of the deprecated clients (deleted with them).
    "ios/App/Components/Components.swift",
    "android/app/src/main/kotlin/com/baseapp/android/components/AppComponents.kt",
]

const ROOTS = ["firebase/functions/src", "web/app/src", "ios/App", "android/app/src/main"]
const EXTENSIONS = /\.(ts|tsx|swift|kt)$/

export function callSites(root = repoRoot) {
    const sites = []
    const walk = (dir) => {
        let entries
        try {
            entries = readdirSync(path.join(root, dir))
        } catch {
            return
        }
        for (const name of entries) {
            const rel = `${dir}/${name}`
            if (name === "node_modules" || name === "generated" || name.startsWith(".")) continue
            const stat = statSync(path.join(root, rel))
            if (stat.isDirectory()) walk(rel)
            else if (EXTENSIONS.test(name) && !KERNEL_DEFINITIONS.some((prefix) => rel.startsWith(prefix))) {
                readFileSync(path.join(root, rel), "utf8")
                    .split("\n")
                    .forEach((line, index) => {
                        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return // comments are not calls
                        for (const { pattern, replacement } of DEPRECATED) {
                            if (pattern.test(line))
                                sites.push({ file: rel, line: index + 1, code: line.trim(), replacement })
                        }
                    })
            }
        }
    }
    for (const dir of ROOTS) walk(dir)
    return sites
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const sites = callSites()
    if (process.argv.includes("--json")) {
        console.log(JSON.stringify(sites, null, 2))
    } else if (sites.length > 0) {
        const { flags } = JSON.parse(readFileSync(path.join(repoRoot, "scripts/kernel-flags.json"), "utf8"))
        const flag = flags.find((candidate) => candidate.name === "liveKeyedTopics")
        console.log(`Deprecated live calls (they work until ${flag?.expires ?? "the next kernel release"}):`)
        for (const site of sites)
            console.log(`  ${site.file}:${site.line}  ${site.code}\n      -> ${site.replacement}`)
    }
}
