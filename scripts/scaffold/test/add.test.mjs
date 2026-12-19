// The scaffold commands (scripts/scaffold/add.mjs, run by `spaceboy add`)
// against fixtures made from this starter's own files: each edits exactly
// the files the starter expects, a second run changes nothing, and the
// generated backend type-checks.
//
//   npm run test:scaffold-add

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
    cpSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { run } from "../add.mjs"
import { migrationNameReport } from "../check-migrations.mjs"
import { scheduleFor } from "../lib/job.mjs"
import { migrationNameProblem, nextMigrationName } from "../lib/migrations.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
const functions = "firebase/functions"
const scratch = mkdtempSync(path.join(tmpdir(), "scaffold-add-"))
after(() => rmSync(scratch, { recursive: true, force: true }))

const DEPLOY = {
    templateKey: "repobot-auth",
    capabilities: ["AUTH", "DATABASE"],
    authMethods: ["email-code"],
}

/** A project holding the starter's real seam files (and two of its migrations). */
function fixture(name, { deploy = DEPLOY } = {}) {
    const root = path.join(scratch, name)
    for (const rel of [
        `${functions}/src/Data/TablePrefix.ts`,
        `${functions}/src/Jobs/JobsRegistry.ts`,
        `${functions}/src/index.ts`,
        "env.manifest.json",
    ]) {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
        cpSync(path.join(repoRoot, rel), path.join(root, rel))
    }
    const migrations = path.join(root, functions, "migrations")
    mkdirSync(migrations, { recursive: true })
    for (const file of readdirSync(path.join(repoRoot, functions, "migrations"))
        .filter((f) => f.endsWith(".sql"))
        .slice(-2)) {
        cpSync(path.join(repoRoot, functions, "migrations", file), path.join(migrations, file))
    }
    cpSync(
        path.join(repoRoot, functions, "migrations/20260731T000013__create_job_runs.sql"),
        path.join(migrations, "20260731T000013__create_job_runs.sql"),
    )
    if (deploy !== null)
        writeFileSync(path.join(root, "repobot.deploy.json"), JSON.stringify(deploy, null, 4) + "\n")
    return root
}

const add = (root, ...args) => run([...args, "--root", root])
const read = (root, rel) => readFileSync(path.join(root, rel), "utf8")
const changes = (result) => Object.fromEntries(result.files.map((file) => [file.path, file.change]))

/** Every file under `root`, with its bytes, to prove a second run wrote nothing. */
function snapshot(root) {
    const files = {}
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) walk(full)
            else files[path.relative(root, full)] = readFileSync(full, "utf8")
        }
    }
    walk(root)
    return files
}

describe("add table", () => {
    test("writes the migration, the Drizzle mirror, the domain database and the prefix; a re-run changes nothing", () => {
        const root = fixture("table")
        const result = add(
            root,
            "table",
            "traffic_days",
            "--columns",
            "repo:text, day:date, views:integer=0, note:text?",
            "--unique",
            "repo,day",
            "--index",
            "day",
            "--domain",
            "Traffic",
        )
        const migration = result.summary.migration
        assert.match(migration, /^\d{8}T\d{6}__create_traffic_days\.sql$/)
        assert.deepEqual(changes(result), {
            [`${functions}/src/Data/Traffic/TrafficDay.ts`]: "created",
            [`${functions}/src/Data/TrafficDatabase.ts`]: "created",
            [`${functions}/migrations/${migration}`]: "created",
            [`${functions}/src/Data/TablePrefix.ts`]: "edited",
        })
        const sql = read(root, `${functions}/migrations/${migration}`)
        assert.match(sql, /CREATE TABLE traffic_days \(\n    id text PRIMARY KEY,/)
        assert.match(
            sql,
            /    views integer NOT NULL DEFAULT 0,\n    note text,\n    CONSTRAINT traffic_days_repo_day_unique UNIQUE \(repo, day\)\n\);/,
        )
        assert.match(sql, /CREATE INDEX traffic_days_day_idx ON traffic_days \(day\);/)
        const mirror = read(root, `${functions}/src/Data/Traffic/TrafficDay.ts`)
        assert.match(mirror, /export const trafficDaysTable = baseTable\(\n    "traffic_days",/)
        assert.match(mirror, /views: integer\("views"\)\.notNull\(\)\.default\(0\),/)
        assert.match(mirror, /note: text\("note"\),/)
        assert.match(mirror, /unique\("traffic_days_repo_day_unique"\)\.on\(table\.repo, table\.day\)/)
        assert.match(mirror, /export type TrafficDay = /)
        assert.match(
            read(root, `${functions}/src/Data/TrafficDatabase.ts`),
            /export const trafficDb = createDomainDatabase\(\{\n    trafficDaysTable,\n\}\)/,
        )
        assert.match(
            read(root, `${functions}/src/Data/TablePrefix.ts`),
            /\n    \/\/ Traffic\n    traffic_days: "tday",\n\} as const/,
        )

        const before = snapshot(root)
        const again = add(root, "table", "traffic_days", "--domain", "Traffic")
        assert.equal(again.changed, false)
        assert.ok(again.files.every((file) => file.change === "unchanged"))
        assert.deepEqual(snapshot(root), before)
    })

    test("a second table of the domain joins its database module and prefix group", () => {
        const root = fixture("table-two")
        add(root, "table", "traffic_days", "--columns", "repo:text", "--domain", "Traffic")
        const result = add(root, "table", "traffic_repos", "--columns", "repo:text", "--domain", "Traffic")
        assert.equal(changes(result)[`${functions}/src/Data/TrafficDatabase.ts`], "edited")
        const database = read(root, `${functions}/src/Data/TrafficDatabase.ts`)
        assert.match(database, /import \{ trafficReposTable \} from "\.\/Traffic\/TrafficRepo\.js"\n/)
        assert.match(
            database,
            /createDomainDatabase\(\{\n    trafficReposTable,\n    trafficDaysTable,\n\}\)/,
        )
        assert.match(
            read(root, `${functions}/src/Data/TablePrefix.ts`),
            /    \/\/ Traffic\n    traffic_days: "tday",\n    traffic_repos: "trep",\n\} as const/,
        )
    })

    test("refuses a table the starter has, and bad columns, with the expected form", () => {
        const root = fixture("table-refusals")
        assert.throws(
            () => add(root, "table", "job_runs"),
            /Table job_runs already exists .*spaceboy add migration alter_job_runs/,
        )
        assert.throws(() => add(root, "table", "Bad-Name"), /snake_case, for example traffic_days/)
        assert.throws(
            () => add(root, "table", "things", "--columns", "id:text"),
            /added to every table already/,
        )
        assert.throws(
            () => add(root, "table", "things", "--columns", "a:varchar"),
            /unknown type "varchar".*types: text, integer/,
        )
        assert.throws(
            () => add(root, "table", "things", "--columns", "a:text=hello"),
            /cannot default to "hello"/,
        )
        assert.throws(
            () => add(root, "table", "things", "--columns", "a:text", "--unique", "b"),
            /"b" is not one of this table's --columns/,
        )
        assert.deepEqual(readdirSync(path.join(root, functions, "src/Data")), ["TablePrefix.ts"])
    })

    test("--dry-run reports and writes nothing", () => {
        const root = fixture("table-dry")
        const before = snapshot(root)
        const result = add(root, "table", "notes", "--columns", "title:text", "--dry-run")
        assert.equal(result.changed, true)
        assert.deepEqual(snapshot(root), before)
    })
})

describe("add job", () => {
    test("registers the job, writes its handler, declares JOBS; a re-run changes nothing", () => {
        const root = fixture("job")
        const result = add(
            root,
            "job",
            "fetch-traffic",
            "--every",
            "1d",
            "--at",
            "03:00",
            "--domain",
            "Traffic",
        )
        assert.deepEqual(changes(result), {
            [`${functions}/src/Services/Traffic/FetchTrafficJob.ts`]: "created",
            [`${functions}/src/Jobs/JobsRegistry.ts`]: "edited",
            "repobot.deploy.json": "edited",
        })
        const registry = read(root, `${functions}/src/Jobs/JobsRegistry.ts`)
        assert.match(
            registry,
            /import \{ runFetchTrafficJob \} from "\.\.\/Services\/Traffic\/FetchTrafficJob\.js"\n\n/,
        )
        assert.match(
            registry,
            /        name: "fetch-traffic",\n        \/\/ Daily at 03:00 UTC\.\n        schedule: "0 3 \* \* \*",/,
        )
        assert.match(registry, /await runFetchTrafficJob\(\)\n        \},\n    \},\n\]\n/)
        assert.match(
            read(root, `${functions}/src/Services/Traffic/FetchTrafficJob.ts`),
            /export async function runFetchTrafficJob\(\): Promise<void>/,
        )
        assert.deepEqual(JSON.parse(read(root, "repobot.deploy.json")).capabilities, [
            "AUTH",
            "DATABASE",
            "JOBS",
        ])
        assert.deepEqual(result.next.at(-1), "spaceboy jobs run fetch-traffic --environment development")

        const before = snapshot(root)
        assert.equal(
            add(root, "job", "fetch-traffic", "--every", "1d", "--at", "03:00", "--domain", "Traffic")
                .changed,
            false,
        )
        assert.deepEqual(snapshot(root), before)
        const differs = add(root, "job", "fetch-traffic", "--every", "1h", "--domain", "Traffic")
        assert.equal(differs.changed, false)
        assert.match(differs.notes.join(" "), /registered already with schedule "0 3 \* \* \*"/)
    })

    test("intervals become UTC cron expressions; impossible ones say what works", () => {
        const cases = {
            "5m": "*/5 * * * *",
            "15m": "*/15 * * * *",
            "60m": "0 * * * *",
            "1h": "0 * * * *",
            "6h": "0 */6 * * *",
            "1d": "0 0 * * *",
            "7d": "0 0 * * 0",
        }
        for (const [every, cron] of Object.entries(cases)) {
            assert.equal(scheduleFor({ every }).schedule, cron, every)
        }
        assert.equal(scheduleFor({ every: "1h", at: ":15" }).schedule, "15 * * * *")
        assert.equal(scheduleFor({ every: "1d", at: "03:30" }).schedule, "30 3 * * *")
        assert.equal(scheduleFor({ cron: "0  3 * * 1-5" }).schedule, "0 3 * * 1-5")
        assert.throws(() => scheduleFor({ every: "1m" }), /ticks jobs every 5 minutes/)
        assert.throws(() => scheduleFor({ every: "7m" }), /must divide an hour/)
        assert.throws(() => scheduleFor({ every: "daily" }), /Intervals: 5m/)
        assert.throws(() => scheduleFor({ cron: "@hourly" }), /5-field numeric cron/)
        assert.throws(() => scheduleFor({}), /--every <interval>/)
    })

    test("without repobot.deploy.json (the kernel itself) it notes the capability instead", () => {
        const root = fixture("job-kernel", { deploy: null })
        const result = add(root, "job", "tidy", "--every", "30m")
        assert.match(result.notes.join(" "), /JOBS was not declared/)
    })
})

describe("add endpoint", () => {
    test("writes the handler, the lazy export and the site route; a re-run changes nothing", () => {
        const root = fixture("endpoint")
        const result = add(root, "endpoint", "traffic", "--path", "/api/**")
        assert.deepEqual(changes(result), {
            [`${functions}/src/CloudFunctions/Traffic.ts`]: "created",
            [`${functions}/src/index.ts`]: "edited",
            "repobot.deploy.json": "edited",
        })
        const index = read(root, `${functions}/src/index.ts`)
        assert.match(
            index,
            /\n\)\n\nexport const traffic__request__api = lazyOnRequest\(\{ cors: true \}, \(\) =>\n    import\("\.\/CloudFunctions\/Traffic\.js"\)\.then\(\(module\) => module\.buildTrafficExpressApp\(\)\),\n\)\n/,
        )
        const handler = read(root, `${functions}/src/CloudFunctions/Traffic.ts`)
        assert.match(handler, /export function buildTrafficExpressApp\(\): express\.Express/)
        assert.match(handler, /app\.use\("\/api", routes\)\n    app\.use\(routes\)/)
        assert.match(handler, /every method, with the body, the Authorization header and\n \* cookies/)
        const manifest = JSON.parse(read(root, "repobot.deploy.json"))
        assert.deepEqual(manifest.apiRoutes, [{ path: "/api/**", function: "traffic__request__api" }])
        assert.equal(manifest.documentRoutes, undefined)

        const before = snapshot(root)
        assert.equal(add(root, "endpoint", "traffic", "--path", "/api/**").changed, false)
        assert.deepEqual(snapshot(root), before)
    })

    test("moves its own route from documentRoutes (an older add endpoint) to apiRoutes; another function's stays", () => {
        const root = fixture("endpoint-legacy")
        writeFileSync(
            path.join(root, "repobot.deploy.json"),
            JSON.stringify({
                ...JSON.parse(read(root, "repobot.deploy.json")),
                documentRoutes: [
                    { path: "/api/**", function: "traffic__request__api" },
                    { path: "/v/*", function: "share__request__api" },
                ],
            }),
        )
        const result = add(root, "endpoint", "traffic", "--path", "/api/**")
        assert.match(result.notes.join(" "), /Moved \/api\/\*\* from documentRoutes to apiRoutes/)
        const manifest = JSON.parse(read(root, "repobot.deploy.json"))
        assert.deepEqual(manifest.apiRoutes, [{ path: "/api/**", function: "traffic__request__api" }])
        assert.deepEqual(manifest.documentRoutes, [{ path: "/v/*", function: "share__request__api" }])
        assert.throws(
            () => add(root, "endpoint", "other", "--path", "/v/*"),
            /document route for share__request__api/,
        )
    })

    test("refuses names over the deploy budget, kernel functions and bad site routes", () => {
        const root = fixture("endpoint-refusals")
        assert.throws(() => add(root, "endpoint", "a_very_long_endpoint"), /limit is 30/)
        assert.throws(() => add(root, "endpoint", "graphql"), /exported from .* already/)
        assert.throws(() => add(root, "endpoint", "x", "--path", "/*"), /not a site route/)
        assert.throws(() => add(root, "endpoint", "x", "--path", "/auth/x"), /not a site route/)
    })
})

describe("add env", () => {
    test("declares a secret and a public value in env.manifest.json; a re-run changes nothing", () => {
        const root = fixture("env")
        add(root, "env", "GITHUB_TOKEN", "--secret")
        const result = add(root, "env", "SITE_NAME", "--public", "--value", "Traffic")
        const manifest = JSON.parse(read(root, "env.manifest.json"))
        const vars = manifest.vars.slice(-2)
        assert.deepEqual(vars[0], {
            name: "GITHUB_TOKEN",
            package: "firebase/functions",
            class: "secret",
            environments: ["local", "dev", "prod"],
            description: "Set with `spaceboy secrets set`; never committed.",
        })
        assert.equal(vars[1].class, "public")
        assert.equal(vars[1].localDefault, "Traffic")
        // The starter's formatting (inline arrays) is kept: only the new entries differ.
        assert.match(read(root, "env.manifest.json"), /"environments": \["local", "dev", "prod"\],\n/)
        assert.match(result.next.join(" "), /spaceboy secrets set SITE_NAME/)

        const before = snapshot(root)
        assert.equal(add(root, "env", "GITHUB_TOKEN", "--secret").changed, false)
        assert.deepEqual(snapshot(root), before)
    })

    test("refuses a missing class, VITE_ names and a committed secret value", () => {
        const root = fixture("env-refusals")
        assert.throws(() => add(root, "env", "KEY"), /--secret .* or --public/)
        assert.throws(() => add(root, "env", "VITE_KEY", "--public"), /VITE_ names are reserved/)
        assert.throws(
            () => add(root, "env", "KEY", "--secret", "--value", "x"),
            /never goes in a committed file/,
        )
        assert.throws(() => add(root, "env", "lower", "--secret"), /UPPER_SNAKE_CASE/)
    })
})

describe("migration names", () => {
    test("add migration names the file after every existing one", () => {
        const root = fixture("migration")
        writeFileSync(path.join(root, functions, "migrations", "29991231T235959__from_the_future.sql"), "")
        const result = add(root, "migration", "add_traffic_notes")
        assert.equal(result.summary.migration, "30000101T000000__add_traffic_notes.sql")
        assert.equal(add(root, "migration", "add_traffic_notes").changed, false)
        assert.throws(
            () => add(root, "migration", "Add Notes"),
            /lowercase words joined by underscores, for example add_traffic_notes/,
        )
    })

    test("validation says the pattern and gives an example", () => {
        const now = new Date(Date.UTC(2026, 11, 14, 15, 30, 0))
        assert.equal(migrationNameProblem("20261214T153000__create_notes.sql"), undefined)
        assert.match(
            migrationNameProblem("2026-12-14_create_notes.sql", now),
            /invalid name\. Expected <YYYYMMDD>T<HHMMSS>__<snake_case_description>\.sql: .* for example 20261214T153000__create_traffic_days\.sql\. Create one with `spaceboy add migration <description>`/,
        )
        assert.match(migrationNameProblem("20261214T1530__x.sql", now), /invalid name/)
        assert.match(migrationNameProblem("20261214T153000__Create-Notes.sql", now), /invalid name/)
        assert.match(migrationNameProblem("20260231T120000__x.sql", now), /not a real UTC date/)
        assert.equal(nextMigrationName([], "x", now), "20261214T153000__x.sql")
        assert.equal(nextMigrationName(["20261214T153000__a.sql"], "x", now), "20261214T153001__x.sql")
    })

    test("the check fails a new bad name and only warns about one that shipped", () => {
        const root = fixture("check")
        const git = (...args) =>
            execFileSync(
                "git",
                ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
                { stdio: "pipe" },
            )
        git("init", "-q")
        writeFileSync(path.join(root, functions, "migrations", "001_shipped.sql"), "")
        git("add", "-A")
        git("commit", "-qm", "init")
        writeFileSync(path.join(root, functions, "migrations", "002_new.sql"), "")
        const report = migrationNameReport(root)
        assert.equal(report.warnings.length, 1)
        assert.match(report.warnings[0], /"001_shipped\.sql".*It has shipped \(HEAD\)/)
        assert.equal(report.errors.length, 1)
        assert.match(report.errors[0], /"002_new\.sql" has an invalid name/)
    })
})

test("the generated backend type-checks against the starter", { timeout: 240_000 }, () => {
    const root = path.join(scratch, "compile")
    for (const rel of [
        `${functions}/src`,
        `${functions}/generated`,
        `${functions}/migrations`,
        `${functions}/tsconfig.json`,
        `${functions}/package.json`,
        "env.manifest.json",
        ".prettierrc",
    ]) {
        cpSync(path.join(repoRoot, rel), path.join(root, rel), { recursive: true })
    }
    symlinkSync(path.join(repoRoot, "node_modules"), path.join(root, "node_modules"))
    symlinkSync(path.join(repoRoot, functions, "node_modules"), path.join(root, functions, "node_modules"))
    writeFileSync(path.join(root, "repobot.deploy.json"), JSON.stringify(DEPLOY, null, 4) + "\n")
    // The app code only (src/): the starter's tests and scripts reach outside the backend package.
    writeFileSync(
        path.join(root, functions, "tsconfig.src.json"),
        JSON.stringify({ extends: "./tsconfig.json", include: ["src", "generated"] }),
    )
    add(
        root,
        "table",
        "traffic_days",
        "--columns",
        "repo:text, day:date, views:integer=0, at:timestamptz=now, meta:jsonb?, ok:boolean=true, n:bigint?, r:double?, a:numeric?",
        "--unique",
        "repo,day",
        "--index",
        "day",
        "--domain",
        "Traffic",
    )
    add(root, "table", "traffic_repos", "--columns", "repo:text", "--domain", "Traffic")
    add(root, "table", "notes")
    add(root, "job", "fetch-traffic", "--every", "1d", "--domain", "Traffic")
    add(root, "endpoint", "traffic", "--path", "/api/**")
    add(root, "endpoint", "hooks")
    try {
        execFileSync(
            path.join(repoRoot, "node_modules/.bin/tsc"),
            ["-p", path.join(root, functions, "tsconfig.src.json"), "--noEmit"],
            { stdio: "pipe", encoding: "utf8" },
        )
    } catch (error) {
        assert.fail(`The generated code does not type-check:\n${error.stdout}${error.stderr}`)
    }
    execFileSync(path.join(repoRoot, "node_modules/.bin/prettier"), ["--check", `${functions}/src`], {
        cwd: root,
        stdio: "pipe",
    })
})
