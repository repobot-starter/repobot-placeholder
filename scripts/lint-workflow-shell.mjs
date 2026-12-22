#!/usr/bin/env node
// Flags the two ways a multi-line `run:` step can swallow a failing command.
// actionlint and shellcheck do not cover either.
//   1. A workflow without `defaults: run: shell: bash`. Only an explicit `shell: bash`
//      runs `bash -eo pipefail`; the implicit default is `bash -e`, so
//      `cmd | tee log` hides cmd's failure.
//   2. A non-final `a && b` line. `set -e` ignores a failure of any command in an
//      `&&` list except the last, so `a && b` followed by more lines never stops on `a`.
//      Write them as separate lines. `[ test ] && cmd` is exempt (the test is meant to be falsy).
// Opt out of one line with a trailing `# ci-lint: allow`.
// Usage: node scripts/lint-workflow-shell.mjs [file-or-dir ...]   (default .github/workflows)
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const DEFAULT_DIRS = [".github/workflows", ".github/app-build-repo/workflows"]
const indentOf = (s) => s.length - s.trimStart().length

// Returns [{ line, text }] for each literal-block `run: |` (the script, de-indented).
// Folded `run: >-` blocks are one command line, so they have no non-final lines.
export function runBlocks(yaml) {
    const lines = yaml.split("\n")
    const blocks = []
    for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*)(?:- )?run:\s*\|[+-]?\s*(?:#.*)?$/.exec(lines[i])
        if (!m) continue
        const keyIndent = m[1].length + (lines[i].includes("- run:") ? 2 : 0)
        const body = []
        let j = i + 1
        for (; j < lines.length; j++) {
            if (lines[j].trim() !== "" && indentOf(lines[j]) <= keyIndent) break
            body.push(lines[j])
        }
        const base = Math.min(...body.filter((l) => l.trim()).map(indentOf), Infinity)
        blocks.push({ line: i + 2, text: body.map((l) => l.slice(Math.min(base, indentOf(l)))) })
        i = j - 1
    }
    return blocks
}

// Joins `\` continuations, drops comments and heredoc bodies; keeps source line numbers.
export function logicalLines(script) {
    const out = []
    let cur = null
    let heredoc = null
    let quote = null // an open ' or " carried over from a previous line
    script.forEach((raw, idx) => {
        if (heredoc) {
            if (raw.trim() === heredoc) heredoc = null
            return
        }
        const allow = /#\s*ci-lint:\s*allow/.test(raw)
        const line = quote ? raw : raw.replace(/(^|\s)#.*$/, "$1")
        if (!quote) {
            const h = /<<-?\s*['"]?(\w+)['"]?/.exec(line)
            if (h) heredoc = h[1]
        }
        for (let k = 0; k < line.length; k++) {
            const c = line[k]
            if (quote) {
                if (c === "\\" && quote === '"') k++
                else if (c === quote) quote = null
            } else if (c === "\\") k++
            else if (c === "'" || c === '"') quote = c
        }
        if (cur) {
            cur.text += " " + line.trim()
            cur.allow ||= allow
        } else {
            cur = { n: idx, text: line.trim(), allow }
        }
        if (quote) return
        if (/\\$/.test(cur.text)) cur.text = cur.text.slice(0, -1)
        else if (/(&&|\|\||\|)$/.test(cur.text)) {
            /* operator continues on the next line */
        } else {
            if (cur.text) out.push(cur)
            cur = null
        }
    })
    if (cur?.text) out.push(cur)
    return out
}

const mask = (s) => {
    // Blank out quoted strings and $(...) / `...` so their && and | are not seen.
    let prev
    let r = s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""')
    do {
        prev = r
        r = r.replace(/\$\([^()]*\)|`[^`]*`/g, '""')
    } while (r !== prev)
    // A ( ... ) subshell is one command: its own last status is the result.
    do {
        prev = r
        r = r.replace(/\([^()]*\)/g, "()")
    } while (r !== prev)
    return r
}

export function findAndLists(script) {
    const lines = logicalLines(script)
    const hits = []
    lines.slice(0, -1).forEach((l) => {
        if (l.allow) return
        const t = mask(l.text)
        if (!t.includes("&&")) return
        if (/^(if|elif|while|until|!)\b/.test(t) || /\bthen$/.test(t)) return // conditions are checked
        for (const seg of t.split(/;|\bdo\b|\bthen\b|\belse\b/)) {
            const parts = seg.split("&&").map((p) => p.trim())
            const isTest = (p) => /^(\[\[? |test |command -v )/.test(p)
            if (parts.length < 2 || (parts.length === 2 && isTest(parts[0]))) continue // `[ guard ] && cmd`
            hits.push({ n: l.n, text: l.text })
            break
        }
    })
    return hits
}

export function lintWorkflow(yaml) {
    const problems = []
    const hasDefault = /^defaults:\s*\n\s+run:\s*\n\s+shell:\s*bash\b/m.test(yaml)
    const blocks = runBlocks(yaml)
    if (!hasDefault && blocks.length) {
        problems.push({
            line: 1,
            msg: "missing top-level `defaults: run: shell: bash` (needed for pipefail)",
        })
    }
    for (const b of blocks) {
        for (const h of findAndLists(b.text)) {
            problems.push({
                line: b.line + h.n,
                msg: `non-final \`&&\` list swallows a failure; split into lines: ${h.text}`,
            })
        }
    }
    return problems
}

function files(p) {
    if (statSync(p).isFile()) return [p]
    return readdirSync(p)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => join(p, f))
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] || ".")).href) {
    const targets = process.argv.slice(2)
    let bad = 0
    for (const f of (targets.length ? targets : DEFAULT_DIRS.filter(existsSync)).flatMap(files)) {
        for (const p of lintWorkflow(readFileSync(f, "utf8"))) {
            console.log(`${f}:${p.line}: ${p.msg}`)
            bad++
        }
    }
    process.exit(bad ? 1 : 0)
}
