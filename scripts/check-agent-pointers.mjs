#!/usr/bin/env node
// Every pointer an agent is handed resolves: in the generated AGENTS.md and
// in every capability card (scripts/lib/agent-cards.mjs, rendered with every
// capability and both phones), each repo path (backticked, or in a code
// comment) exists, each `docs/x.md` or `AGENTS.md` "Section" names a real
// heading of that file at any level, each `docs/x.md#anchor` is a heading's
// anchor, each `spaceboy api <name>` is a card and, with --cli, each
// `spaceboy <command> --flag` is a flag of that command in the published
// CLI. An agent that follows a dead pointer searches, guesses and falls
// back to the slow way (Paint Arena 2: a "## A real-time game" grep for a
// "###" heading, then polling).
//
//   node scripts/check-agent-pointers.mjs [--root <dir>] [--cli "<command>"]
//       exit 1 on a broken pointer; --cli runs `<command> ... --help` (CI:
//       the published @spaceboy-ai/cli) to check command flags
//
// llms.txt is the platform's; its own CI checks it the same way.

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { readInputs } from "./agents-md.mjs"
import { anchorOf, CARD_NAMES, cardSections, headingsOf, renderCard } from "./lib/agent-cards.mjs"
import { ALL_CAPABILITIES, AGENTS_FILE, isGenerated } from "./lib/agents-md-render.mjs"
import { isEntrypoint } from "./lib/is-entry.mjs"

/** Path roots a pointer may start with; `src/` is the functions source, as the cards say. */
const PATH = /^(?:docs|src|web|ios|android|scripts|firebase|packs|Graphql)\//
/** Root guidance files a pointer may name, with a "Section". */
const ROOT_DOC = /^(?:AGENTS|README|CLAUDE)\.md$/
const isPointer = (token) => PATH.test(token) || ROOT_DOC.test(token.split("#")[0])
/** A bare repo path in a code comment (`// src/Services/Jobs/ContinuableJobs.ts (yours)`). */
const COMMENT_PATH =
    /(?<![\w/.:-])((?:docs|src|web|ios|android|scripts|firebase|packs|Graphql)\/[\w./<>*-]*[\w/>*])/g
/** The guide's worked example (a "Runs" domain, a "remind" job): files the reader is told to create. */
const EXAMPLES = [/(?:^|\/)Runs(?:\/|\.ts$)/]

function isIgnored(root, rel) {
    try {
        execFileSync("git", ["-C", root, "check-ignore", "-q", rel], { stdio: "ignore" })
        return true
    } catch {
        return false
    }
}

/** The broken pointers in one text, as "<where>: <problem>" lines. */
export function brokenPointersIn(root, where, text, sections = undefined) {
    const problems = []
    const readDoc = (rel) =>
        existsSync(path.join(root, rel)) ? readFileSync(path.join(root, rel), "utf8") : undefined
    let fenced = false
    for (const line of text.split("\n")) {
        if (/^\s*```/.test(line)) {
            fenced = !fenced
            continue
        }
        if (fenced) {
            // Code: only paths in its comments are pointers.
            const comment = /(?:^|\s)(?:\/\/|#)\s(.*)$/.exec(line)?.[1] ?? ""
            for (const match of comment.matchAll(COMMENT_PATH)) problems.push(...checkPath(match[1], where))
        }
        for (const match of line.matchAll(/spaceboy api ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)) {
            if (!CARD_NAMES.includes(match[1])) {
                problems.push(`${where}: \`spaceboy api ${match[1]}\` is not a card`)
            } else if (
                match[2] !== undefined &&
                sections !== undefined &&
                !sections.get(match[1]).includes(match[2])
            ) {
                problems.push(
                    `${where}: \`spaceboy api ${match[1]} ${match[2]}\` is not a section of ${match[1]}`,
                )
            }
        }
        if (fenced) continue
        const tokens = [...line.matchAll(/`([^`\s]+)`/g)]
        tokens.forEach((match, index) => {
            const [rel, anchor] = match[1].split("#")
            if (
                !isPointer(match[1]) ||
                /[<*]|\.\.\./.test(rel) ||
                EXAMPLES.some((example) => example.test(rel))
            )
                return
            const file = rel.startsWith("src/") ? `firebase/functions/${rel}` : rel
            const missing = checkPath(match[1], where)
            if (missing.length > 0) {
                problems.push(...missing)
                return
            }
            if (!rel.endsWith(".md")) return
            const headings = headingsOf(readDoc(file) ?? "")
            if (anchor !== undefined && !headings.some((heading) => anchorOf(heading) === anchor)) {
                problems.push(`${where}: \`${match[1]}\`: no heading has the anchor #${anchor}`)
            }
            // `docs/x.md` "Section", "Other section": quoted names up to the next path.
            const end = tokens.slice(index + 1).find((next) => isPointer(next[1]))?.index ?? line.length
            const tail = line.slice(match.index + match[0].length, end)
            for (const quoted of tail.matchAll(/"([^"]+)"/g)) {
                if (!headings.includes(quoted[1])) {
                    problems.push(`${where}: ${rel} has no heading "${quoted[1]}"`)
                }
            }
        })
    }
    return problems

    function checkPath(token, where) {
        const rel = token.split("#")[0]
        if (/[<*]|\.\.\./.test(rel) || EXAMPLES.some((example) => example.test(rel))) return []
        const file = rel.startsWith("src/") ? `firebase/functions/${rel}` : rel
        const exists =
            existsSync(path.join(root, file)) ||
            (file.endsWith(".js") && existsSync(path.join(root, file.replace(/\.js$/, ".ts")))) ||
            isIgnored(root, file)
        return exists ? [] : [`${where}: \`${token}\` does not exist`]
    }
}

/** `spaceboy` invocations in code spans and code blocks: the command words and the flags. */
export function cliInvocations(text) {
    const spans = []
    let fenced = false
    for (const line of text.split("\n")) {
        if (/^\s*```/.test(line)) fenced = !fenced
        else if (fenced) spans.push(line.replace(/(?:^|\s)#\s.*$/, ""))
        else spans.push(...[...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]))
    }
    const invocations = []
    for (const span of spans) {
        for (const part of span.split(/;|&&|\|\||\||\$\(|\)/)) {
            const at = part.search(/(?:^|\s)spaceboy\s/)
            if (at === -1) continue
            const tokens = part.slice(at).trim().split(/\s+/).slice(1)
            const words = []
            for (const token of tokens) {
                if (!/^[a-z][a-z0-9-]*$/.test(token)) break
                words.push(token)
            }
            const flags = tokens.filter((token) => /^--[a-z]/.test(token)).map((token) => token.split("=")[0])
            invocations.push({ words, flags })
        }
    }
    return invocations
}

/** Checks flags against `<cli> <command> --help`; `run(args)` answers the help text. */
export function brokenCliFlags(where, text, run) {
    const helpOf = new Map()
    const help = (words) => {
        const key = words.join(" ")
        if (!helpOf.has(key)) {
            const out = run([...words, "--help"])
            const section = (name) => {
                const at = out.indexOf(`\n${name}:\n`)
                if (at === -1) return []
                const rest = out.slice(at + name.length + 3)
                return rest.slice(0, rest.search(/\n\S|\n\n|$/)).split("\n")
            }
            const options = new Set(
                section("Options").flatMap((line) =>
                    [
                        ...(/^ {2}(-[^ ].*?)(?: {2}|$)/.exec(line)?.[1] ?? "").matchAll(/--[a-z][a-z0-9-]*/g),
                    ].map((match) => match[0]),
                ),
            )
            const commands = new Set(
                section("Commands")
                    .map((line) => /^ {2}([a-z][a-z0-9-]*)/.exec(line)?.[1])
                    .filter(Boolean),
            )
            helpOf.set(key, { options, commands })
        }
        return helpOf.get(key)
    }
    const problems = []
    for (const { words, flags } of cliInvocations(text)) {
        const command = []
        for (const word of words) {
            if (!help(command).commands.has(word)) break
            command.push(word)
        }
        const known = new Set([...help(command).options, ...help([]).options])
        for (const flag of flags) {
            if (!known.has(flag)) problems.push(`${where}: \`spaceboy ${command.join(" ")}\` has no ${flag}`)
        }
    }
    return [...new Set(problems)]
}

/** Every broken pointer in the project's generated AGENTS.md and in every card. */
export function brokenPointers(root, { cli } = {}) {
    const problems = []
    const texts = []
    const agentsPath = path.join(root, AGENTS_FILE)
    const agents = existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : undefined
    if (agents !== undefined && isGenerated(agents)) texts.push([AGENTS_FILE, agents])
    const inputs = {
        ...readInputs(root),
        kernel: true,
        capabilities: [...ALL_CAPABILITIES, "IOS", "ANDROID"],
        platforms: ["WEB", "IOS", "ANDROID"],
        authMethods: ["email-code", "password", "anonymous"],
    }
    for (const name of CARD_NAMES) texts.push([`spaceboy api ${name}`, renderCard(name, inputs)])
    const sections = new Map(
        CARD_NAMES.map((name) => [name, cardSections(name, inputs).map((part) => part.name)]),
    )
    for (const [where, text] of texts) {
        problems.push(...brokenPointersIn(root, where, text, sections))
        if (cli !== undefined) problems.push(...brokenCliFlags(where, text, cli))
    }
    return problems
}

if (isEntrypoint(import.meta.url)) {
    const rootAt = process.argv.indexOf("--root")
    const root =
        rootAt === -1
            ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
            : path.resolve(process.argv[rootAt + 1])
    const cliAt = process.argv.indexOf("--cli")
    const cli =
        cliAt === -1
            ? undefined
            : (args) => {
                  const [command, ...prefix] = process.argv[cliAt + 1].split(" ")
                  return execFileSync(command, [...prefix, ...args], {
                      encoding: "utf8",
                      stdio: ["ignore", "pipe", "pipe"],
                  })
              }
    const problems = brokenPointers(root, { cli })
    if (problems.length > 0) {
        console.error(`Agent pointers that do not resolve (${problems.length}):\n- ${problems.join("\n- ")}`)
        process.exit(1)
    }
    console.log(
        `Every path, section, anchor and card named in AGENTS.md and the cards resolves${cli === undefined ? " (CLI flags not checked: no --cli)" : ", and every spaceboy flag exists"}.`,
    )
}
