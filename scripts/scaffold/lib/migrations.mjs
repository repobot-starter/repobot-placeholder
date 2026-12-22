// Migration file names: the one pattern, its validation and the next free name.
//
// firebase/functions/migrations/<YYYYMMDD>T<HHMMSS>__<snake_case_description>.sql
// The timestamp is UTC. Migrations apply in file-name order, so a new file
// must sort after every file already there.

import { readdirSync } from "node:fs"

export const MIGRATION_PATTERN_TEXT = "<YYYYMMDD>T<HHMMSS>__<snake_case_description>.sql"
const MIGRATION_NAME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})__([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/
const DESCRIPTION = /^[a-z0-9]+(?:_[a-z0-9]+)*$/

/** "20261214T153000" for a Date, in UTC. */
export function formatTimestamp(date) {
    const pad = (value) => String(value).padStart(2, "0")
    return (
        `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
        `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
    )
}

/** An example name with the current UTC time, for messages. */
export function exampleMigrationName(description = "create_traffic_days", now = new Date()) {
    return `${formatTimestamp(now)}__${description}.sql`
}

/** Why `file` is not a valid migration name, or undefined when it is. */
export function migrationNameProblem(file, now = new Date()) {
    const expected =
        `Expected ${MIGRATION_PATTERN_TEXT}: a UTC timestamp, two underscores, then lowercase words joined by ` +
        `underscores, for example ${exampleMigrationName("create_traffic_days", now)}. ` +
        "Create one with `spaceboy add migration <description>` (or `spaceboy add table <name>`)."
    const match = MIGRATION_NAME.exec(file)
    if (match === null) {
        return `Migration "${file}" has an invalid name. ${expected}`
    }
    const [, year, month, day, hour, minute, second] = match.map(Number)
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
    const real =
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day &&
        hour < 24 &&
        minute < 60 &&
        second < 60
    if (!real) {
        return `Migration "${file}" has a timestamp that is not a real UTC date and time. ${expected}`
    }
    return undefined
}

export function requireDescription(description) {
    if (!DESCRIPTION.test(description ?? "")) {
        return false
    }
    return true
}

/** The .sql files in a migrations directory, in apply order. */
export function migrationFiles(dir) {
    return readdirSync(dir)
        .filter((file) => file.endsWith(".sql"))
        .sort()
}

/**
 * The name for a new migration: now (UTC), or one second after the newest
 * well-formed file when that one is later (a clock behind, or a file dated
 * ahead), so the new file always applies last.
 */
export function nextMigrationName(existingFiles, description, now = new Date()) {
    let at = new Date(Math.floor(now.getTime() / 1000) * 1000)
    for (const file of existingFiles) {
        const match = MIGRATION_NAME.exec(file)
        if (match === null) continue
        const [, year, month, day, hour, minute, second] = match.map(Number)
        const stamp = Date.UTC(year, month - 1, day, hour, minute, second)
        if (stamp >= at.getTime()) {
            at = new Date(stamp + 1000)
        }
    }
    return `${formatTimestamp(at)}__${description}.sql`
}
