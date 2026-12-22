// `add job <name> --every <interval>`: a handler in the owning domain, its
// entry in the jobs registry (src/Jobs/JobsRegistry.ts) and the JOBS
// capability that makes the platform tick it (docs/jobs.md).

import { pascal, requireDomain, requireMatch } from "./names.mjs"
import { addImport, ensureCapability, PATHS, renderTemplate, ScaffoldError } from "./project.mjs"

const EVERY_EXAMPLE =
    "5m, 10m, 15m, 30m (minutes), 1h, 2h, 6h (hours), 1d (daily) or 7d (weekly, Sundays); " +
    "--at HH:MM sets the UTC time of a daily or weekly job, --at :MM the minute of an hourly one; " +
    'or pass --cron "<5-field cron, UTC>"'

/** A 5-field UTC cron expression and its plain-words description for an --every/--at/--cron choice. */
export function scheduleFor({ every, at, cron }) {
    if (cron !== undefined) {
        if (every !== undefined || at !== undefined) {
            throw new ScaffoldError("Pass either --cron or --every/--at, not both.", 2)
        }
        const fields = cron.trim().split(/\s+/)
        if (fields.length !== 5 || !fields.every((field) => /^[0-9*,\-/]+$/.test(field))) {
            throw new ScaffoldError(
                `--cron "${cron}" is not a 5-field numeric cron expression (minute hour day-of-month month ` +
                    'day-of-week, UTC), for example "0 3 * * *". Names (MON), @macros and seconds are not supported.',
                2,
            )
        }
        return { schedule: fields.join(" "), words: `cron "${fields.join(" ")}" (UTC)` }
    }
    if (every === undefined) {
        throw new ScaffoldError(`Say how often: --every <interval>. Intervals: ${EVERY_EXAMPLE}.`, 2)
    }
    const match = /^(\d+)\s*(m|min|h|d)$/.exec(every.trim())
    if (match === null) {
        throw new ScaffoldError(`--every ${every} is not an interval. Intervals: ${EVERY_EXAMPLE}.`, 2)
    }
    const amount = Number(match[1])
    const unit = match[2] === "min" ? "m" : match[2]
    if (unit === "m") {
        if (at !== undefined) throw new ScaffoldError("--at applies to hourly, daily and weekly jobs only.", 2)
        if (amount < 5) {
            throw new ScaffoldError(
                `--every ${every} is too often: the platform ticks jobs every 5 minutes. Use 5m or more, or the ` +
                    "background worker for continuous work (`spaceboy api worker`).",
                2,
            )
        }
        if (amount === 60) return scheduleFor({ every: "1h" })
        if (amount > 60 || 60 % amount !== 0) {
            throw new ScaffoldError(`--every ${every}: minutes must divide an hour (5, 10, 15, 20, 30). Or use --cron.`, 2)
        }
        return { schedule: `*/${amount} * * * *`, words: `every ${amount} minutes` }
    }
    if (unit === "h") {
        const minute = at === undefined ? 0 : parseMinute(at)
        if (amount === 24) return scheduleFor({ every: "1d", at: at === undefined ? undefined : `00:${pad(minute)}` })
        if (amount < 1 || amount > 23 || 24 % amount !== 0) {
            throw new ScaffoldError(`--every ${every}: hours must divide a day (1, 2, 3, 4, 6, 8, 12). Or use --cron.`, 2)
        }
        const hours = amount === 1 ? "*" : `*/${amount}`
        return {
            schedule: `${minute} ${hours} * * *`,
            words: amount === 1 ? `hourly at :${pad(minute)}` : `every ${amount} hours at :${pad(minute)}`,
        }
    }
    const { hour, minute } = at === undefined ? { hour: 0, minute: 0 } : parseTime(at)
    if (amount === 1) {
        return { schedule: `${minute} ${hour} * * *`, words: `daily at ${pad(hour)}:${pad(minute)} UTC` }
    }
    if (amount === 7) {
        return { schedule: `${minute} ${hour} * * 0`, words: `weekly on Sunday at ${pad(hour)}:${pad(minute)} UTC` }
    }
    throw new ScaffoldError(`--every ${every}: days are 1d (daily) or 7d (weekly). Or use --cron.`, 2)
}

const pad = (value) => String(value).padStart(2, "0")

function parseTime(at) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(at)
    if (match === null || Number(match[1]) > 23 || Number(match[2]) > 59) {
        throw new ScaffoldError(`--at ${at} is not a UTC time; expected HH:MM, for example --at 03:00.`, 2)
    }
    return { hour: Number(match[1]), minute: Number(match[2]) }
}

function parseMinute(at) {
    const match = /^(?:\d{1,2})?:(\d{2})$/.exec(at)
    if (match === null || Number(match[1]) > 59) {
        throw new ScaffoldError(`--at ${at}: an hourly job takes the minute, for example --at :15.`, 2)
    }
    return Number(match[1])
}

export function addJob(project, name, options) {
    const job = requireMatch(name, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, "Job name", "kebab-case, for example fetch-traffic")
    const { schedule, words } = scheduleFor(options)
    const domain = requireDomain(options.domain ?? pascal(job))
    const handlerName = `run${pascal(job)}Job`
    const handlerFile = `${PATHS.services}/${domain}/${pascal(job)}Job.ts`
    const description = (options.description ?? `Runs ${job} (${words}).`).replace(/\\/g, "\\\\").replace(/"/g, '\\"')

    const registry = project.readRequired(PATHS.jobsRegistry, "the job cannot be registered")
    const existing = new RegExp(`name:\\s*"${job}"`).exec(registry)
    if (existing !== null) {
        const current = /schedule:\s*"([^"]*)"/.exec(registry.slice(existing.index))?.[1]
        project.unchanged(PATHS.jobsRegistry)
        if (current !== undefined && current !== schedule) {
            project.note(
                `${job} is registered already with schedule "${current}"; nothing changed. ` +
                    `Edit its schedule in ${PATHS.jobsRegistry} to use "${schedule}".`,
            )
        }
    }

    project.create(
        handlerFile,
        renderTemplate("job.ts.template", { job, handlerName, words, domain }),
    )

    if (existing === null) {
        const start = registry.indexOf("export const scheduledJobs")
        const close = start < 0 ? -1 : registry.indexOf("\n]\n", start)
        if (close < 0) {
            throw new ScaffoldError(`${PATHS.jobsRegistry} has no \`export const scheduledJobs = [ ... ]\`; edit it by hand.`)
        }
        const entry =
            `    {\n` +
            `        name: "${job}",\n` +
            `        // ${words[0].toUpperCase() + words.slice(1)}.\n` +
            `        schedule: "${schedule}",\n` +
            `        description: "${description}",\n` +
            `        handler: async () => {\n` +
            `            await ${handlerName}()\n` +
            `        },\n` +
            `    },`
        let source = registry.slice(0, close) + "\n" + entry + registry.slice(close)
        source = addImport(source, handlerName, `../Services/${domain}/${pascal(job)}Job.js`)
        project.update(PATHS.jobsRegistry, source)
    }

    ensureCapability(project, "JOBS", "for the platform to run its jobs")

    return {
        summary: { job, schedule, words, handler: `${handlerFile}#${handlerName}` },
        next: ["npm run check", "spaceboy push", `spaceboy jobs run ${job} --environment development`],
        usage:
            `Put the work in ${handlerFile} (or call your domain's service from it). ` +
            "It must be safe to run twice and to skip once (`spaceboy api jobs scheduled`).",
    }
}
