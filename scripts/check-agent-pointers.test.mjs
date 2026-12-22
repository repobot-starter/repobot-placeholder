import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

import { brokenCliFlags, brokenPointers, brokenPointersIn } from "./check-agent-pointers.mjs"
import { anchorOf } from "./lib/agent-cards.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const scratch = mkdtempSync(path.join(tmpdir(), "agent-pointers-"))
after(() => rmSync(scratch, { recursive: true, force: true }))
mkdirSync(path.join(scratch, "docs"))
writeFileSync(
    path.join(scratch, "docs/live.md"),
    "# Live\n\n## Publishing\n\n### A real-time game: the recipe\n",
)

test("this kernel's AGENTS.md and every card resolve", () => {
    assert.deepEqual(brokenPointers(repoRoot), [])
})

test("a section is found at any heading level, by its exact name", () => {
    assert.deepEqual(
        brokenPointersIn(scratch, "t", '`docs/live.md` "A real-time game: the recipe", "Publishing"'),
        [],
    )
    assert.deepEqual(brokenPointersIn(scratch, "t", '`docs/live.md` "A real-time game"'), [
        't: docs/live.md has no heading "A real-time game"',
    ])
})

test("missing files, anchors and cards are reported", () => {
    assert.deepEqual(brokenPointersIn(scratch, "t", "`docs/gone.md`"), ["t: `docs/gone.md` does not exist"])
    assert.deepEqual(brokenPointersIn(scratch, "t", "`docs/live.md#a-real-time-game-the-recipe`"), [])
    assert.deepEqual(brokenPointersIn(scratch, "t", "`docs/live.md#the-recipe`"), [
        "t: `docs/live.md#the-recipe`: no heading has the anchor #the-recipe",
    ])
    assert.deepEqual(brokenPointersIn(scratch, "t", "read `spaceboy api live-game`"), [])
    const sections = new Map([["auth", ["caller"]]])
    assert.deepEqual(brokenPointersIn(scratch, "t", "read `spaceboy api auth caller`", sections), [])
    assert.deepEqual(brokenPointersIn(scratch, "t", "read `spaceboy api auth callers`", sections), [
        "t: `spaceboy api auth callers` is not a section of auth",
    ])
    assert.deepEqual(brokenPointersIn(scratch, "t", "read `spaceboy api multiplayer`"), [
        "t: `spaceboy api multiplayer` is not a card",
    ])
})

test("placeholders and the worked example are not pointers", () => {
    assert.deepEqual(
        brokenPointersIn(
            scratch,
            "t",
            "`src/Services/<Domain>/` `web/app/src/View/<Area>/` `src/Services/Runs/RemindJob.ts`",
        ),
        [],
    )
})

test("anchors follow GitHub's rule", () => {
    assert.equal(anchorOf("In the web app: `useLive`"), "in-the-web-app-uselive")
    assert.equal(anchorOf("A real-time game: the recipe"), "a-real-time-game-the-recipe")
})

test("root guidance files and their sections, at any heading level", () => {
    writeFileSync(path.join(scratch, "AGENTS.md"), "# Guide\n\n### Signed-in calls\n")
    assert.deepEqual(brokenPointersIn(scratch, "t", '`AGENTS.md` "Signed-in calls"'), [])
    assert.deepEqual(brokenPointersIn(scratch, "t", '`AGENTS.md` "Signed-in calls and test users"'), [
        't: AGENTS.md has no heading "Signed-in calls and test users"',
    ])
    assert.deepEqual(brokenPointersIn(scratch, "t", "`README.md`"), ["t: `README.md` does not exist"])
})

test("paths in code comments are pointers; code itself is not", () => {
    const code = (body) => ["```ts", body, "```"].join("\n")
    assert.deepEqual(brokenPointersIn(scratch, "t", code("// docs/live.md: the recipe")), [])
    assert.deepEqual(brokenPointersIn(scratch, "t", code("const x = 1 // see docs/gone.md")), [
        "t: `docs/gone.md` does not exist",
    ])
    assert.deepEqual(brokenPointersIn(scratch, "t", code('import { x } from "docs/gone.md"')), [])
})

test("spaceboy flags must exist on that command in the CLI's help", () => {
    const helps = {
        "--help":
            "Usage: spaceboy\n\nOptions:\n  --json  JSON\n  -h, --help  help\n\nCommands:\n  app  Apps\n  push [options]  Push\n",
        "app --help":
            "Usage: spaceboy app\n\nOptions:\n  -h, --help  help\n\nCommands:\n  signin [options]  Sign in\n",
        "app signin --help":
            "Usage: spaceboy app signin\n\nOptions:\n  --email <email>  Email\n  --link           A link\n",
        "push --help": "Usage: spaceboy push\n\nOptions:\n  --no-wait  Do not wait\n",
    }
    const run = (args) => helps[args.join(" ")]
    const text =
        "`spaceboy app signin --email rider@example.com --link --json`\n```bash\nspaceboy push --no-wait --wait-for-it  # --not-a-flag\n```"
    assert.deepEqual(brokenCliFlags("t", text, run), ["t: `spaceboy push` has no --wait-for-it"])
})
