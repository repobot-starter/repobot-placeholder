// `add env <NAME> --secret|--public`: the variable's entry in
// env.manifest.json, the one list of every variable the app reads
// (bootstrap:env, `spaceboy secrets doctor` and the platform read it).
//
// `add migration <description>`: an empty, correctly named migration.

import { exampleMigrationName, migrationFiles, nextMigrationName, requireDescription } from "./migrations.mjs"
import { requireMatch } from "./names.mjs"
import { PATHS, renderTemplate, ScaffoldError } from "./project.mjs"

/** The index of the `]` closing the array that starts at `open` (string-aware). */
function closingBracket(text, open) {
    let depth = 0
    let inString = false
    for (let i = open; i < text.length; i++) {
        const char = text[i]
        if (inString) {
            if (char === "\\") i++
            else if (char === '"') inString = false
            continue
        }
        if (char === '"') inString = true
        else if (char === "[" || char === "{") depth++
        else if (char === "]" || char === "}") {
            depth--
            if (depth === 0) return i
        }
    }
    return -1
}

export function addEnv(project, name, options) {
    const variable = requireMatch(name, /^[A-Z][A-Z0-9_]{0,63}$/, "Variable name", "UPPER_SNAKE_CASE, for example GITHUB_TOKEN")
    if (options.secret === options.public) {
        throw new ScaffoldError(
            "Say what it is: --secret (a key or password; server only, never in git) or --public (safe to show, " +
                "such as a publishable key the server hands to the browser).",
            2,
        )
    }
    if (variable.startsWith("VITE_")) {
        throw new ScaffoldError(
            "VITE_ names are reserved: the platform does not set browser build variables. A value the browser " +
                "needs is committed in the code or served by your API; declare it here without the VITE_ prefix " +
                "for the server to read.",
            2,
        )
    }
    const envClass = options.secret ? "secret" : "public"
    if (envClass === "secret" && options.value !== undefined) {
        throw new ScaffoldError("A secret's value never goes in a committed file; set it with `spaceboy secrets set` instead.", 2)
    }
    const pkg = options.package ?? "firebase/functions"

    const source = project.readRequired(PATHS.envManifest, "the variable cannot be declared")
    let manifest
    try {
        manifest = JSON.parse(source)
    } catch (error) {
        throw new ScaffoldError(`${PATHS.envManifest} is not valid JSON (${error.message}); fix it first.`)
    }
    const existing = (manifest.vars ?? []).find((entry) => entry.name === variable && entry.package === pkg)
    const setCommand =
        envClass === "secret"
            ? `printf %s "$VALUE" | spaceboy secrets set ${variable} --environment development`
            : `spaceboy secrets set ${variable} --value <value> --environment development`
    const result = {
        summary: { name: variable, class: existing?.class ?? envClass, package: pkg },
        next: ["npm run bootstrap:env   (adds it to your local .env.local)", setCommand, "spaceboy push"],
        usage: `Read it with process.env.${variable} in ${pkg}.`,
    }
    if (existing !== undefined) {
        project.unchanged(PATHS.envManifest)
        if (existing.class !== envClass) {
            project.note(`${variable} is declared already as class "${existing.class}"; nothing changed.`)
        }
        return result
    }

    const entry = {
        name: variable,
        package: pkg,
        class: envClass,
        environments: ["local", "dev", "prod"],
        ...(options.value !== undefined ? { localDefault: options.value } : {}),
        description:
            options.description ??
            (envClass === "secret" ? "Set with `spaceboy secrets set`; never committed." : "A value safe to show."),
    }
    const varsKey = source.search(/"vars"\s*:\s*\[/)
    const open = varsKey < 0 ? -1 : source.indexOf("[", varsKey)
    const close = open < 0 ? -1 : closingBracket(source, open)
    if (close < 0) {
        throw new ScaffoldError(`${PATHS.envManifest} has no "vars" array; add the entry by hand.`)
    }
    const lines = Object.entries(entry).map(
        ([key, value]) =>
            `            ${JSON.stringify(key)}: ${Array.isArray(value) ? `[${value.map((v) => JSON.stringify(v)).join(", ")}]` : JSON.stringify(value)}`,
    )
    const block = `        {\n${lines.join(",\n")}\n        }`
    const before = source.slice(0, close).replace(/\s*$/, "")
    const separator = before.endsWith("[") ? "\n" : ",\n"
    project.update(PATHS.envManifest, before + separator + block + "\n    " + source.slice(close))
    return result
}

export function addMigration(project, description) {
    if (!requireDescription(description)) {
        throw new ScaffoldError(
            `Migration description "${description ?? ""}" is not valid. Expected lowercase words joined by ` +
                `underscores, for example add_traffic_notes (the file becomes ${exampleMigrationName("add_traffic_notes")}).`,
            2,
        )
    }
    const files = migrationFiles(project.abs(PATHS.migrations))
    const existing = files.find((file) => file.endsWith(`__${description}.sql`))
    const file = existing ?? nextMigrationName(files, description)
    const rel = `${PATHS.migrations}/${file}`
    if (existing !== undefined) {
        project.unchanged(rel)
    } else {
        project.create(rel, renderTemplate("migration.sql.template", { description: description.replace(/_/g, " ") }))
    }
    return {
        summary: { migration: file },
        next: ["(write the SQL, and update the table's Drizzle mirror under firebase/functions/src/Data/)", "npm run check", "npm run migrate", "spaceboy push"],
        usage: `Write the SQL in ${rel}.`,
    }
}
