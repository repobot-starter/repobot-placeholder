#!/usr/bin/env node
// Scaffold commands: wire a table, job, endpoint, variable or migration into
// this project exactly as the starter expects, so nobody hand-edits the
// registries. `spaceboy add ...` runs this file in the project; so does
// `npm run add -- ...`. Kernel-owned (scripts/scaffold is a refresh-managed
// surface), so a kernel update keeps the generators in step with the code
// they generate for.
//
//   node scripts/scaffold/add.mjs table <name> [--columns "a:text, b:integer?"] [--unique a,b] [--index a] [--domain D] [--prefix p]
//   node scripts/scaffold/add.mjs job <name> --every 1d [--at 03:00] | --cron "0 3 * * *" [--domain D] [--description "..."]
//   node scripts/scaffold/add.mjs endpoint <name> [--path /api/**]
//   node scripts/scaffold/add.mjs room <name> [--hz 10] [--players 4] [--seconds 180] [--path /api/matches/**] [--channel]
//   node scripts/scaffold/add.mjs page <name> --path /orders [--signed-in]
//   node scripts/scaffold/add.mjs screen <name> [--title "Runs"] [--icon house]
//   node scripts/scaffold/add.mjs env <NAME> --secret|--public [--value v] [--description "..."]
//   node scripts/scaffold/add.mjs migration <description>
//
// Every command is idempotent: run twice, the second run changes nothing.
// Options for all: --json (one JSON object on stdout), --dry-run (report,
// write nothing), --root <dir> (the project; default: this checkout).
// Exit codes: 0 done, 1 the project cannot be edited safely, 2 usage.

import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { addEndpoint } from "./lib/endpoint.mjs"
import { addEnv, addMigration } from "./lib/env.mjs"
import { addJob } from "./lib/job.mjs"
import { addRoom } from "./lib/room.mjs"
import { addPage } from "./lib/page.mjs"
import { Project, ScaffoldError } from "./lib/project.mjs"
import { addScreen } from "./lib/screen.mjs"
import { addTable } from "./lib/table.mjs"

const KINDS = {
    table: {
        run: addTable,
        valueFlags: ["columns", "domain", "entity", "prefix"],
        listFlags: ["unique", "index"],
        boolFlags: ["live"],
    },
    job: { run: addJob, valueFlags: ["every", "at", "cron", "domain", "description"] },
    endpoint: { run: addEndpoint, valueFlags: ["path"] },
    room: { run: addRoom, valueFlags: ["hz", "players", "seconds", "path"], boolFlags: ["channel"] },
    page: { run: addPage, valueFlags: ["path"], boolFlags: ["signedIn"] },
    screen: { run: addScreen, valueFlags: ["title", "icon"] },
    env: { run: addEnv, valueFlags: ["value", "description", "package"], boolFlags: ["secret", "public"] },
    migration: { run: (project, name) => addMigration(project, name) },
}

const USAGE = `Usage: spaceboy add <table|job|endpoint|room|page|screen|env|migration> <name> [options]
  table <name>        [--columns "repo:text, day:date, views:integer=0, note:text?"] [--unique repo,day] [--index day] [--domain Traffic] [--live]
  job <name>          --every 5m|1h|1d|7d [--at 03:00] | --cron "0 3 * * *" [--domain Traffic] [--description "..."]
  endpoint <name>     [--path /api/**]   (an HTTP function; --path also serves it on the app's site)
  room <name>         [--hz 10] [--players 4] [--seconds 180] [--path "/api/matches/**"] [--channel]   (a live room: you write step(), the kit runs the match)
  page <name>         --path /orders [--signed-in]   (a web page and its route registry entry)
  screen <name>       [--title "Runs"] [--icon house]   (a phone screen on each app, in AppNav; --icon: an SF Symbol)
  env <NAME>          --secret | --public [--value v] [--description "..."]
  migration <description>   (an empty, correctly named SQL migration)
Options: --json, --dry-run`

export function parseArgs(argv) {
    const [kind, ...rest] = argv
    const spec = KINDS[kind]
    if (spec === undefined) {
        throw new ScaffoldError(kind === undefined ? USAGE : `Unknown kind "${kind}".\n${USAGE}`, 2)
    }
    const options = { json: false, dryRun: false }
    const positional = []
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]
        if (!arg.startsWith("--")) {
            positional.push(arg)
            continue
        }
        const [flag, inline] = arg.slice(2).split(/=(.*)/s, 2)
        const key = flag.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
        if (key === "json" || key === "dryRun" || (spec.boolFlags ?? []).includes(key)) {
            options[key] = true
            continue
        }
        const takesValue =
            key === "root" || (spec.valueFlags ?? []).includes(key) || (spec.listFlags ?? []).includes(key)
        if (!takesValue) {
            throw new ScaffoldError(`Unknown option --${flag} for "add ${kind}".\n${USAGE}`, 2)
        }
        const value = inline ?? rest[++i]
        if (value === undefined) {
            throw new ScaffoldError(`--${flag} needs a value.`, 2)
        }
        if ((spec.listFlags ?? []).includes(key)) {
            options[key] = [...(options[key] ?? []), value]
        } else {
            options[key] = value
        }
    }
    if (positional.length !== 1) {
        throw new ScaffoldError(`"add ${kind}" takes one name.\n${USAGE}`, 2)
    }
    return { kind, name: positional[0], options }
}

/** Formats the TypeScript files a command wrote with the project's prettier, when it is installed. */
function format(project) {
    const files = project.changedPaths().filter((file) => /\.tsx?$/.test(file))
    const prettier = path.join(project.root, "node_modules", ".bin", "prettier")
    if (files.length === 0 || project.dryRun || !existsSync(prettier)) return
    try {
        execFileSync(prettier, ["--write", "--log-level", "warn", ...files], {
            cwd: project.root,
            stdio: "pipe",
        })
    } catch {
        project.note("prettier could not format the new code; the pre-commit hook will.")
    }
}

export function run(argv) {
    const { kind, name, options } = parseArgs(argv)
    const root = path.resolve(
        options.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
    )
    const project = new Project(root, { dryRun: options.dryRun })
    const result = KINDS[kind].run(project, name, options)
    format(project)
    return {
        ok: true,
        kind,
        name,
        dryRun: options.dryRun,
        changed: project.changedPaths().length > 0,
        files: project.files,
        ...result,
        notes: project.notes,
        json: options.json,
    }
}

/** What `add` prints: the files it changed, notes, the usage and the next commands; at most MAX_OUTPUT_CHARS. */
export const MAX_OUTPUT_CHARS = 1200

export function renderOutput(result) {
    const verb = result.dryRun ? "would be " : ""
    const lines = []
    for (const file of result.files) {
        lines.push(`  ${(verb + file.change).padEnd(result.dryRun ? 18 : 10)} ${file.path}`)
    }
    if (!result.changed) lines.push("Nothing to change: it is all there already.")
    for (const note of result.notes) lines.push(`Note: ${note}`)
    if (result.usage) lines.push(result.usage)
    lines.push(`Next: ${result.next.join("\n      ")}`)
    return lines.join("\n")
}

function print(result) {
    console.log(renderOutput(result))
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const json = process.argv.includes("--json")
    try {
        const { json: _json, ...result } = run(process.argv.slice(2))
        if (json) {
            console.log(JSON.stringify(result, null, 2))
        } else {
            print(result)
        }
    } catch (error) {
        const exitCode = error instanceof ScaffoldError ? error.exitCode : 1
        if (json) {
            console.log(JSON.stringify({ ok: false, error: { message: error.message, exitCode } }, null, 2))
        } else {
            console.error(error instanceof ScaffoldError ? error.message : error.stack)
        }
        process.exit(exitCode)
    }
}
