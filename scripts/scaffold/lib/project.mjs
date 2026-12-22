// The project a scaffold command edits, and the record of what it changed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// The AGENTS.md generator lives outside this refresh-managed folder: a project
// whose scaffold was refreshed without it keeps working, its guide untouched.
const agentsMd = await optionalImport(new URL("../../agents-md.mjs", import.meta.url).href)

/** The module, or undefined when it is not there; any other failure (a broken module) still throws. */
export async function optionalImport(specifier) {
    try {
        return await import(specifier)
    } catch (error) {
        if (error?.code === "ERR_MODULE_NOT_FOUND") return undefined
        throw error
    }
}

export const TEMPLATES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates")

export const PATHS = {
    migrations: "firebase/functions/migrations",
    tablePrefix: "firebase/functions/src/Data/TablePrefix.ts",
    data: "firebase/functions/src/Data",
    services: "firebase/functions/src/Services",
    jobsRegistry: "firebase/functions/src/Jobs/JobsRegistry.ts",
    cloudFunctions: "firebase/functions/src/CloudFunctions",
    functionsIndex: "firebase/functions/src/index.ts",
    envManifest: "env.manifest.json",
    deployManifest: "repobot.deploy.json",
}

/** A refusal with the exact problem; `exitCode` 2 is a usage error, 1 a project the command cannot edit safely. */
export class ScaffoldError extends Error {
    constructor(message, exitCode = 1) {
        super(message)
        this.exitCode = exitCode
    }
}

/**
 * The files one command touches. Every write goes through here, so the
 * command can report exactly what it created and edited, and `--dry-run`
 * reports the same without writing.
 */
export class Project {
    constructor(root, { dryRun = false } = {}) {
        this.root = root
        this.dryRun = dryRun
        this.files = []
        this.notes = []
        this.pending = new Map()
    }

    abs(rel) {
        return path.join(this.root, rel)
    }

    exists(rel) {
        return this.pending.has(rel) || existsSync(this.abs(rel))
    }

    read(rel) {
        if (this.pending.has(rel)) return this.pending.get(rel)
        return readFileSync(this.abs(rel), "utf8")
    }

    readRequired(rel, why) {
        if (!this.exists(rel)) {
            throw new ScaffoldError(`${rel} is missing, so ${why}. Is this a Spaceboy starter project?`)
        }
        return this.read(rel)
    }

    /** Creates `rel` with `content`; an existing file is left alone and reported unchanged. */
    create(rel, content) {
        if (this.exists(rel)) {
            this.record(rel, "unchanged")
            return false
        }
        this.write(rel, content)
        this.record(rel, "created")
        return true
    }

    /** Rewrites `rel` when `content` differs from what is there. */
    update(rel, content) {
        const before = this.read(rel)
        if (before === content) {
            this.record(rel, "unchanged")
            return false
        }
        this.write(rel, content)
        this.record(rel, "edited")
        return true
    }

    unchanged(rel) {
        this.record(rel, "unchanged")
    }

    note(text) {
        this.notes.push(text)
    }

    write(rel, content) {
        this.pending.set(rel, content)
        if (this.dryRun) return
        mkdirSync(path.dirname(this.abs(rel)), { recursive: true })
        writeFileSync(this.abs(rel), content)
    }

    record(rel, change) {
        const existing = this.files.find((file) => file.path === rel)
        if (existing === undefined) {
            this.files.push({ path: rel, change })
        } else if (existing.change === "unchanged" && change !== "unchanged") {
            existing.change = change
        }
    }

    /** Paths this command created or edited. */
    changedPaths() {
        return this.files.filter((file) => file.change !== "unchanged").map((file) => file.path)
    }
}

/** Fills `{{name}}` placeholders in a template file under scripts/scaffold/templates/. */
export function renderTemplate(name, values) {
    const template = readFileSync(path.join(TEMPLATES_DIR, name), "utf8")
    return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
        if (!(key in values)) {
            throw new Error(`Template ${name} uses {{${key}}}, which the generator does not supply.`)
        }
        return values[key]
    })
}

/** Inserts `text` before the first match of `pattern` at or after `from`; throws when there is none. */
export function insertBefore(source, pattern, text, from, what) {
    const match = pattern.exec(source.slice(from))
    if (match === null) {
        throw new ScaffoldError(`Could not find ${what}; edit it by hand.`)
    }
    const at = from + match.index
    return source.slice(0, at) + text + source.slice(at)
}

/** Adds an `import { name } from "spec"` after the last top-level import, unless it is already imported. */
export function addImport(source, name, spec) {
    const already = new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["']${escapeRegExp(spec)}["']`)
    if (already.test(source)) return source
    const statement = `import { ${name} } from "${spec}"\n`
    const imports = [...source.matchAll(/^import[\s\S]*?from\s+["'][^"']+["'][ \t]*\n/gm)]
    if (imports.length === 0) return statement + source
    const last = imports[imports.length - 1]
    const at = last.index + last[0].length
    return source.slice(0, at) + statement + source.slice(at)
}

export function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** repobot.deploy.json as an object, or undefined when the project has none (the kernel checkout itself). */
export function readDeployManifest(project) {
    if (!project.exists(PATHS.deployManifest)) return undefined
    try {
        return JSON.parse(project.read(PATHS.deployManifest))
    } catch (error) {
        throw new ScaffoldError(`${PATHS.deployManifest} is not valid JSON (${error.message}); fix it first.`)
    }
}

/** Writes the manifest and, in the same command, the AGENTS.md generated from it (scripts/agents-md.mjs). */
export function writeDeployManifest(project, manifest) {
    project.update(PATHS.deployManifest, JSON.stringify(manifest, null, 4) + "\n")
    // Only a generated guide follows the manifest; a project's own AGENTS.md is left alone.
    if (agentsMd === undefined) return
    const { AGENTS_FILE, isGenerated, readInputs, renderAgentsMd } = agentsMd
    if (!project.exists(AGENTS_FILE) || !isGenerated(project.read(AGENTS_FILE))) return
    const next = renderAgentsMd(readInputs(project.root, (rel) => (project.exists(rel) ? project.read(rel) : undefined)))
    if (next !== project.read(AGENTS_FILE)) project.update(AGENTS_FILE, next)
}

/** Adds a capability to repobot.deploy.json; notes when the project has no deploy manifest. */
export function ensureCapability(project, capability, why) {
    const manifest = readDeployManifest(project)
    if (manifest === undefined) {
        project.note(`No ${PATHS.deployManifest} here, so ${capability} was not declared; a project needs it ${why}.`)
        return
    }
    const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : []
    if (capabilities.includes(capability)) {
        project.unchanged(PATHS.deployManifest)
        return
    }
    manifest.capabilities = [...capabilities, capability]
    writeDeployManifest(project, manifest)
    project.note(`Declared ${capability} in ${PATHS.deployManifest} (${why}).`)
}
