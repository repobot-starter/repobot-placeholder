// AGENTS.md is generated, per project, from what the project declares.
//
// The capability cards (scripts/lib/agent-cards.mjs) are the one source for
// how to call each part of the starter: AGENTS.md carries their summaries,
// `--card` prints a whole card.
//
// The one source of truth for what applies is the project's config: `repobot.deploy.json`
// (capabilities, authMethods, platforms, apiRoutes), the phone app scheme in
// `ios/Project.xcconfig`, and the password policy constant in the auth
// service. This script turns them into a guide with a fixed core and one
// capped line per declared capability (agents-md-render.mjs
// MAX_GUIDE_CHARS). Nothing in it is
// hand-maintained: edit this script (or the config), never AGENTS.md.
//
// The section between the AGENT_MAP markers belongs to
// scripts/generate-agent-map.mjs (compose-pack.sh and the platform's template
// flip stamp it); this script carries it over byte for byte.
//
// Generated at: compose (compose-pack.sh), `spaceboy start`, every scaffold
// or rename that changes the config (scripts/scaffold, rename-app.mjs) and
// `npm run check` (which catches config changed any other way). The
// platform vendors scripts/lib/agents-md-render.mjs and xcconfig.mjs and
// regenerates AGENTS.md in the same commit as its own manifest writes.
//
// An AGENTS.md without the GENERATED_MARKER line is the project's own: it is
// never overwritten. Deleting that line is how a project takes it over.
//
// Usage:
//   node scripts/agents-md.mjs            print the guide for this checkout
//   node scripts/agents-md.mjs --write    write it (prints "changed" or "unchanged")
//   node scripts/agents-md.mjs --check    exit 1 when AGENTS.md is stale
//   node scripts/agents-md.mjs --card <name>   print one card's section index
//   node scripts/agents-md.mjs --card <name> <section>   print one section
//                                         (`spaceboy api <name>` runs this)
//   node scripts/agents-md.mjs --card     list the cards
//   --root <dir>                          another checkout (compose output)

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
    CARD_NAMES,
    cardSections,
    renderCardIndex,
    renderCardSection,
    renderCardSections,
    unknownCardMessage,
} from "./lib/agent-cards.mjs"
import { AGENTS_FILE, inputsFrom, isGenerated, renderAgentsMd } from "./lib/agents-md-render.mjs"
import { isEntrypoint } from "./lib/is-entry.mjs"

export {
    AGENTS_FILE,
    AGENTS_MD_INPUTS,
    ALL_CAPABILITIES,
    extractAgentMap,
    GENERATED_MARKER,
    inputsFrom,
    capabilityLines,
    isGenerated,
    MAX_CORE_CHARS,
    MAX_GUIDE_CHARS,
    renderAgentsMd,
} from "./lib/agents-md-render.mjs"
export {
    CARD_NAMES,
    CARDS,
    cardSections,
    MAX_INDEX_CHARS,
    MAX_LINE_CHARS,
    MAX_LIST_CHARS,
    MAX_SECTION_CHARS,
    renderCard,
    renderCardIndex,
    renderCardSection,
    renderCardSections,
    nearestCards,
    unknownCardMessage,
} from "./lib/agent-cards.mjs"

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** The renderer's inputs read from a checkout on disk (or through `read`). */
export function readInputs(
    root,
    read = (rel) =>
        existsSync(path.join(root, rel)) ? readFileSync(path.join(root, rel), "utf8") : undefined,
) {
    return inputsFrom(read)
}

export function ownsAgentsMd(root) {
    const file = path.join(root, AGENTS_FILE)
    return isGenerated(existsSync(file) ? readFileSync(file, "utf8") : undefined)
}

/**
 * Writes AGENTS.md when it is the generator's and out of date. Answers
 * "changed", "unchanged" or "owned" (the project's own file, left alone).
 */
export function writeAgentsMd(root = defaultRoot) {
    if (!ownsAgentsMd(root)) return "owned"
    const next = renderAgentsMd(readInputs(root))
    const file = path.join(root, AGENTS_FILE)
    if (existsSync(file) && readFileSync(file, "utf8") === next) return "unchanged"
    writeFileSync(file, next)
    return "changed"
}

function main(argv) {
    const rootAt = argv.indexOf("--root")
    const root = rootAt === -1 ? defaultRoot : path.resolve(argv[rootAt + 1])
    const cardAt = argv.indexOf("--card")
    if (cardAt !== -1) {
        const name = argv[cardAt + 1]
        const inputs = readInputs(root)
        if (name === undefined || name.startsWith("--")) {
            process.stdout.write(renderCardIndex(inputs))
            return
        }
        if (!CARD_NAMES.includes(name)) {
            console.error(unknownCardMessage(name, inputs))
            process.exit(2)
        }
        const sectionName = argv[cardAt + 2]
        if (sectionName === undefined || sectionName.startsWith("--")) {
            process.stdout.write(renderCardSections(name, inputs))
            return
        }
        const text = renderCardSection(name, sectionName, inputs)
        if (text === undefined) {
            const names = cardSections(name, inputs).map((part) => part.name)
            console.error(`No section "${sectionName}" in ${name}. Sections: ${names.join(", ")}.`)
            process.exit(2)
        }
        process.stdout.write(text)
        return
    }
    if (argv.includes("--write")) {
        console.log(writeAgentsMd(root))
        return
    }
    const rendered = renderAgentsMd(readInputs(root))
    if (argv.includes("--check")) {
        if (!ownsAgentsMd(root)) return
        if (readFileSync(path.join(root, AGENTS_FILE), "utf8") !== rendered) {
            console.error(`${AGENTS_FILE} is stale: run node scripts/agents-md.mjs --write and commit it.`)
            process.exit(1)
        }
        return
    }
    process.stdout.write(rendered)
}

if (isEntrypoint(import.meta.url)) {
    main(process.argv.slice(2))
}
