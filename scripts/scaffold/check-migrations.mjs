#!/usr/bin/env node
// Migration names: every new file in firebase/functions/migrations/ must be
// <YYYYMMDD>T<HHMMSS>__<snake_case_description>.sql (UTC), because the
// runner applies files in name order. Run by `npm run check`.
//
// A badly named file that has shipped already (it is on origin/main, or
// committed when there is no origin/main) only warns: renaming it would
// make databases apply it twice. Anything newer fails with the expected
// pattern, an example and the command that names files correctly.
//
//   node scripts/scaffold/check-migrations.mjs [repoRoot]

import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { migrationFiles, migrationNameProblem } from "./lib/migrations.mjs"

const MIGRATIONS = "firebase/functions/migrations"

function gitOk(root, args) {
    try {
        execFileSync("git", ["-C", root, ...args], { stdio: "ignore" })
        return true
    } catch {
        return false
    }
}

/** Problems in the repo's migration names: `errors` block, `warnings` are shipped files left as they are. */
export function migrationNameReport(root) {
    const dir = path.join(root, MIGRATIONS)
    const report = { errors: [], warnings: [] }
    if (!existsSync(dir)) return report
    const shippedRef = gitOk(root, ["rev-parse", "--verify", "--quiet", "origin/main"])
        ? "origin/main"
        : "HEAD"
    for (const file of migrationFiles(dir)) {
        const problem = migrationNameProblem(file)
        if (problem === undefined) continue
        if (gitOk(root, ["cat-file", "-e", `${shippedRef}:${MIGRATIONS}/${file}`])) {
            report.warnings.push(
                `${problem} It has shipped (${shippedRef}), so leave it; name new files correctly.`,
            )
        } else {
            report.errors.push(problem)
        }
    }
    return report
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const root = path.resolve(
        process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
    )
    const { errors, warnings } = migrationNameReport(root)
    for (const warning of warnings) console.error(`warning: ${warning}`)
    for (const error of errors) console.error(`error: ${error}`)
    if (errors.length > 0) process.exit(1)
}
