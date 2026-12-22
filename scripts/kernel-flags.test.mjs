// Every kernel flag (scripts/kernel-flags.json) names an owner and an
// expiry date, and none has expired: an expired flag means the deletion it
// promised is overdue (architecture rule 4). `node --test scripts/kernel-flags.test.mjs`

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const { flags } = JSON.parse(readFileSync(path.join(repoRoot, "scripts/kernel-flags.json"), "utf8"))

test("every kernel flag has an owner, what it keeps, its replacement and an expiry date that has not passed", () => {
    assert.ok(Array.isArray(flags))
    const today = new Date().toISOString().slice(0, 10)
    for (const flag of flags) {
        assert.match(flag.name, /^[a-z][A-Za-z0-9]+$/, JSON.stringify(flag))
        assert.ok(typeof flag.owner === "string" && flag.owner !== "", `${flag.name}: no owner`)
        assert.ok(Array.isArray(flag.keeps) && flag.keeps.length > 0, `${flag.name}: what does it keep?`)
        assert.ok(
            typeof flag.replacement === "string" && flag.replacement !== "",
            `${flag.name}: no replacement`,
        )
        assert.match(flag.expires, /^\d{4}-\d{2}-\d{2}$/, `${flag.name}: expires is YYYY-MM-DD`)
        assert.ok(
            flag.expires >= today,
            `${flag.name} expired on ${flag.expires}: delete what it keeps (${flag.keeps.join("; ")}) and the flag`,
        )
    }
})

test("npm run check lists each deprecated live call with its replacement, and skips comments and the kernel's own files", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { callSites } = await import("./check-live-deprecations.mjs")
    const root = mkdtempSync(path.join(tmpdir(), "live-deprecations-"))
    try {
        mkdirSync(path.join(root, "web/app/src/Game"), { recursive: true })
        mkdirSync(path.join(root, "web/app/src/Live"), { recursive: true })
        mkdirSync(path.join(root, "firebase/functions/src/Services/Match"), { recursive: true })
        writeFileSync(
            path.join(root, "web/app/src/Game/Arena.tsx"),
            '// useLive( in a comment\nuseLive([{ key: "match" }], {})\n',
        )
        writeFileSync(path.join(root, "web/app/src/Live/useLive.ts"), "export function useLive(topics) {}\n")
        writeFileSync(
            path.join(root, "firebase/functions/src/Services/Match/Loop.ts"),
            'await liveService.publishData({ key: "match", resourceId: id }, snapshot)\n',
        )
        const sites = callSites(root)
        assert.deepEqual(
            sites.map((site) => `${site.file}:${site.line}`),
            ["firebase/functions/src/Services/Match/Loop.ts:1", "web/app/src/Game/Arena.tsx:2"],
        )
        assert.match(sites[0].replacement, /room\.publish/)
        assert.match(sites[1].replacement, /live\.room/)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})
