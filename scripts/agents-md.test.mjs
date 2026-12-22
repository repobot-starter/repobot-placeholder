// AGENTS.md is generated from repobot.deploy.json (scripts/agents-md.mjs):
// the same config gives the same bytes, a card appears only for what the
// project declares, the guide stays under its 2,000-token budget, the
// AGENT_MAP section survives byte for byte, and a project's own AGENTS.md is
// never overwritten.

import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

import {
    ALL_CAPABILITIES,
    CARD_NAMES,
    CARDS,
    GENERATED_MARKER,
    MAX_INDEX_CHARS,
    MAX_LIST_CHARS,
    MAX_SECTION_CHARS,
    capabilityLines,
    MAX_CORE_CHARS,
    MAX_LINE_CHARS,
    MAX_GUIDE_CHARS,
    ownsAgentsMd,
    readInputs,
    renderAgentsMd,
    renderCard,
    renderCardIndex,
    renderCardSection,
    renderCardSections,
    cardSections,
    writeAgentsMd,
} from "./agents-md.mjs"
import { generatePackMap } from "./generate-agent-map.mjs"
import { optionalImport, Project, writeDeployManifest } from "./scaffold/lib/project.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const scratch = mkdtempSync(path.join(tmpdir(), "agents-md-"))
after(() => rmSync(scratch, { recursive: true, force: true }))

const RUN_CLUB = {
    templateKey: "repobot-auth",
    packKey: "auth",
    capabilities: ["AUTH", "DATABASE", "EMAIL", "IOS", "ANDROID"],
    authMethods: ["email-code", "password", "anonymous"],
    platforms: ["WEB", "IOS", "ANDROID"],
    apiRoutes: [{ path: "/api/**", function: "club__request__api" }],
}

/** A project holding the files the guide is generated from. */
function fixture(name, manifest, agents) {
    const root = path.join(scratch, name)
    for (const rel of [
        "ios/Project.xcconfig",
        "firebase/functions/src/Services/Identity/BuiltinAuth/BuiltinAuthService.ts",
    ]) {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
        cpSync(path.join(repoRoot, rel), path.join(root, rel))
    }
    if (manifest !== undefined)
        writeFileSync(path.join(root, "repobot.deploy.json"), JSON.stringify(manifest, null, 4) + "\n")
    if (agents !== undefined) writeFileSync(path.join(root, "AGENTS.md"), agents)
    return root
}

const render = (manifest, agents) =>
    renderAgentsMd(readInputs(fixture(`r${Math.random().toString(36).slice(2)}`, manifest, agents)))

test("the same config gives the same bytes, whatever the order or case it is declared in", () => {
    const first = render(RUN_CLUB)
    assert.equal(render(RUN_CLUB), first)
    const shuffled = { ...RUN_CLUB, capabilities: ["email", "ANDROID", "database", "IOS", "auth"] }
    assert.equal(render(shuffled), first)
    assert.ok(first.startsWith(`${GENERATED_MARKER}\n`))
})

test("a card appears only for a declared capability", () => {
    const web = render({ capabilities: ["DATABASE"], authMethods: [] })
    assert.doesNotMatch(web, /## Sign-in, test users/)
    assert.doesNotMatch(web, /`mail`:/)
    assert.match(web, /## Phones\n\nOff:/)
    assert.doesNotMatch(web, /xcodebuild/)
    assert.match(web, /Declared in `repobot.deploy.json`: DATABASE\./)
    assert.doesNotMatch(web, /`jobs`:|`payments`:|`push`:|`worker`:/)
    // An undeclared capability's card is still one `spaceboy api` away: nobody declares one just to read it.
    const list = renderCardIndex(
        readInputs(fixture("undeclared", { capabilities: ["DATABASE"], authMethods: [] })),
    )
    assert.match(list, /- `push`: .* \(not declared here\)/)
    assert.match(list, /- `worker`: .* \(not declared here\)/)

    const full = render(RUN_CLUB)
    assert.match(full, /## Sign-in, test users/)
    assert.match(full, /`mail`:/)
    assert.match(full, /cd android && \.\/gradlew assembleDebug/)
    // The project's routes are in the app-config card, one `spaceboy api` away.
    assert.match(
        renderCard("app-config", readInputs(fixture("routes", RUN_CLUB))),
        /`\/api\/\*\*` → `club__request__api`/,
    )

    const jobs = render({ ...RUN_CLUB, capabilities: [...RUN_CLUB.capabilities, "JOBS"] })
    assert.notEqual(jobs, full)
    assert.match(jobs, /Declared in `repobot.deploy.json`: AUTH, DATABASE, EMAIL, JOBS\./)
    assert.match(jobs, /- `jobs`: .*jobsService\.start/)
    const payments = render({ ...RUN_CLUB, capabilities: [...RUN_CLUB.capabilities, "PAYMENTS"] })
    assert.match(payments, /- `payments`: .*paymentsService\.createCheckoutSession/)
})

test("the facts agents used to dig out of the source come from the source", () => {
    const guide = render(RUN_CLUB)
    const source = readFileSync(
        path.join(repoRoot, "firebase/functions/src/Services/Identity/BuiltinAuth/BuiltinAuthService.ts"),
        "utf8",
    )
    const minimum = /const MIN_PASSWORD_LENGTH = (\d+)/.exec(source)
    assert.ok(
        minimum,
        "BuiltinAuthService.ts no longer declares MIN_PASSWORD_LENGTH; update scripts/agents-md.mjs",
    )
    assert.match(guide, new RegExp(`Password \\(min ${minimum[1]} chars\\)`))
    assert.match(guide, /mailService\.sendTemplatedMail\(/)
    assert.match(guide, /-scheme Development /)
    const card = (manifest) =>
        renderCard("auth", readInputs(fixture(`c${Math.random().toString(36).slice(2)}`, manifest)))
    // One call answers "a test user with a token, a password and a link": agents read auth source without it.
    assert.match(card(RUN_CLUB), /auth\.createTestUser\(\{ email: "rider@example\.com" \}\)/)
    assert.match(card(RUN_CLUB), /\{ userId, email, password, token, refreshToken, signInUrl \}/)
    assert.match(card(RUN_CLUB), /auth\.requireUser\(req\)/)
    assert.doesNotMatch(card(RUN_CLUB), /createConfirmedTestUser|principalService/)
    // Agents hand-built sign-in links when the card did not name the command.
    assert.match(card(RUN_CLUB), /spaceboy app signin --email rider@example\.com --link/)
    assert.doesNotMatch(card({ ...RUN_CLUB, authMethods: ["password"] }), /--link/)
})

test("sign-in, files and mail: the calls agents read starter source for are in the cards, and exist in that source", () => {
    const inputs = { ...readInputs(repoRoot), kernel: true }
    const source = (rel) => readFileSync(path.join(repoRoot, rel), "utf8")
    // Each pair: a fact the card must carry, and the source it was read from (kept true by this check).
    for (const [card, fact, rel, proof] of [
        [
            "auth",
            "runtime.authClient.signInWithPassword(email, password)",
            "web/core/src/Auth/BuiltinAuthClient.ts",
            "async signInWithPassword(",
        ],
        [
            "auth",
            "signInWithMagicLink(email)",
            "web/core/src/Auth/BuiltinAuthClient.ts",
            "async verifyEmailOtp(",
        ],
        ["auth", "AuthRequestError", "web/core/src/Auth/AuthClient.ts", "class AuthRequestError"],
        ["auth", "/login?returnTo=", "web/app/src/Config/Router.ts", 'authReturnToParam = "returnTo"'],
        [
            "auth",
            "components.auth.signInWithPassword(email: email, password: password)",
            "ios/App/Components/AuthComponent.swift",
            "func signInWithPassword(email: String, password: String)",
        ],
        [
            "auth",
            "components.auth.signInWithPassword(email, password)",
            "android/app/src/main/kotlin/com/baseapp/android/components/AuthComponent.kt",
            "suspend fun signInWithPassword(email: String, password: String)",
        ],
        [
            "auth",
            '"requires_confirmation":false',
            "firebase/functions/src/Services/Identity/BuiltinAuth/AuthHttpApi.ts",
            "requires_confirmation: false",
        ],
        [
            "auth",
            "`POST /auth/otp {email}`",
            "firebase/functions/src/Services/Identity/BuiltinAuth/AuthHttpApi.ts",
            '"/otp"',
        ],
        [
            "auth",
            "`POST /auth/anonymous`",
            "firebase/functions/src/Services/Identity/BuiltinAuth/AuthHttpApi.ts",
            '"/anonymous"',
        ],
        [
            "files",
            "storageService.getUpload(uploadId)",
            "firebase/functions/src/Services/Storage/StorageService.ts",
            "async getUpload(uploadId: string)",
        ],
        [
            "files",
            "buildPublicFileUrl(storage, ",
            "web/core/src/Storage/StorageApi.ts",
            "export function buildPublicFileUrl(",
        ],
        [
            "files",
            "deriveStorageEndpoint(import.meta.env.VITE_GRAPHQL_URL)",
            "web/core/src/Storage/StorageApi.ts",
            "export function deriveStorageEndpoint(",
        ],
        [
            "files",
            "resolveStorageUrl(storage, url)",
            "web/core/src/Storage/StorageApi.ts",
            "export function resolveStorageUrl(",
        ],
        [
            "files",
            "StorageUploadClient.publicFileURL(endpoint: storage",
            "ios/App/Components/Storage/StorageUploadClient.swift",
            "static func publicFileURL(endpoint: URL, uploadId: String)",
        ],
        [
            "files",
            "StorageUploadClient.publicFileUrl(storage, ",
            "android/app/src/main/kotlin/com/baseapp/android/components/storage/StorageUploadClient.kt",
            "fun publicFileUrl(endpoint: String, uploadId: String)",
        ],
        [
            "files",
            "`GraphQLAvatarApi`",
            "ios/App/Components/Storage/AvatarApi.swift",
            "struct GraphQLAvatarApi",
        ],
        [
            "files",
            "valid 10 minutes",
            "firebase/functions/src/Services/Storage/StorageConfig.ts",
            "downloadUrlTtlSeconds: 10 * 60",
        ],
        [
            "files",
            "20 MB",
            "firebase/functions/src/Services/Storage/StorageConfig.ts",
            "maxSizeBytes: 20 * 1024 * 1024",
        ],
        [
            "files",
            "spaceboy url storage",
            "firebase/functions/src/index.ts",
            "export const storage__request__api",
        ],
        [
            "mail",
            "spaceboy whoami",
            "firebase/functions/src/Services/Identity/TestIdentityEmail.ts",
            "isReservedTestAddress",
        ],
    ]) {
        assert.ok(renderCard(card, inputs).includes(fact), `${card} card lost: ${fact}`)
        assert.ok(source(rel).includes(proof), `${rel} no longer has ${proof}: update the ${card} card`)
    }
    // The DEFAULT profile still refuses HEIC, which the files card tells phones to convert.
    const config = source("firebase/functions/src/Services/Storage/StorageConfig.ts")
    const defaults = config.slice(
        config.indexOf("const defaultProfile"),
        config.indexOf("const driveProfile"),
    )
    assert.doesNotMatch(
        defaults,
        /image\/heic/,
        "DEFAULT accepts HEIC now: drop the files card's JPEG advice",
    )
    assert.match(renderCard("files", inputs), /HEIC is refused/)
})

test("the essentials agents asked for are there, and no platform number is hard-coded", () => {
    const guide = render(RUN_CLUB)
    for (const essential of [
        "--every 1d --at 03:00",
        "spaceboy api <card>",
        "npm run e2e:web",
        "`spaceboy api data graphql`",
        "spaceboy logs",
        "TestFlight",
        "Spaceboy was Repobot",
    ]) {
        assert.ok(guide.includes(essential), `lost: ${essential}`)
    }
    // One `spaceboy api` away rather than in the guide.
    const inputs = readInputs(fixture("essentials", RUN_CLUB))
    for (const [card, essential] of [
        ["auth", "shared dev client"],
        ["auth", "consent clicks"],
        ["auth", "isGuest"],
        ["auth", "auth.createTestUser"],
        ["auth", "signInUrl"],
        ["routing", "auth.requireUser"],
        ["live", "publishData"],
        ["live", "live.query"],
        ["live", "kernel_live_enable"],
        ["routing", "Router.ts"],
        ["app-config", "Config.local.plist"],
        ["live", "spaceboy api live-game"],
        ["live-game", "spaceboy add room"],
        ["live-game", "room.send(arenaRoom"],
        ["live-game", "unacked"],
        ["live-game", "room_full"],
        ["live-game", "Never a whole state object"],
        ["jobs", "spaceboy jobs run"],
        ["jobs", "JobLeaseLostError"],
        ["payments", "hasActiveSubscription"],
        ["payments", "chargeTestOrSaved"],
        ["payments", "no Stripe webhook"],
    ]) {
        assert.ok(renderCard(card, inputs).includes(essential), `${card} card lost: ${essential}`)
    }
    // The mail quota belongs to the platform, not the kernel.
    assert.doesNotMatch(guide, /a day/)
})

test("the guide's budget is a fixed core plus one capped line per capability, for every approved pack", () => {
    const approved = JSON.parse(readFileSync(path.join(repoRoot, "packs/approved.json"), "utf8")).packs
    for (const pack of approved) {
        const map = generatePackMap(repoRoot, pack)
        const inputs = readInputs(
            fixture(
                `budget-${pack}`,
                { ...RUN_CLUB, packKey: pack, capabilities: [...ALL_CAPABILITIES, "IOS", "ANDROID"] },
                `${GENERATED_MARKER}\n${map}\n`,
            ),
        )
        const guide = renderAgentsMd(inputs)
        const lines = capabilityLines(inputs)
        for (const line of lines) {
            assert.ok(line.length <= MAX_LINE_CHARS, `${pack}: ${line.length} > ${MAX_LINE_CHARS}: ${line}`)
            assert.ok(guide.includes(`\n${line}\n`), `${pack}: line not in the guide: ${line}`)
        }
        const core = guide.length - lines.reduce((sum, line) => sum + line.length + 1, 0)
        assert.ok(core <= MAX_CORE_CHARS, `${pack}: core ${core} characters, over ${MAX_CORE_CHARS}`)
        assert.ok(guide.length <= MAX_GUIDE_CHARS, `${pack}: ${guide.length} > ${MAX_GUIDE_CHARS}`)
    }
})

test("every card but the core ones gives AGENTS.md at most one line, within the cap, whatever the config", () => {
    for (const manifest of [
        RUN_CLUB,
        { ...RUN_CLUB, platforms: ["WEB"], authMethods: ["email-code"], apiRoutes: [] },
    ]) {
        const inputs = {
            ...readInputs(fixture(`lines${Math.random().toString(36).slice(2)}`, manifest)),
            kernel: true,
        }
        for (const line of capabilityLines(inputs)) {
            assert.ok(line.length <= MAX_LINE_CHARS, `${line.length} > ${MAX_LINE_CHARS}: ${line}`)
        }
    }
})

test("the AGENT_MAP section is carried over byte for byte", () => {
    const map = "<!-- AGENT_MAP:v1 -->\n## Pack map\n\nexactly  these bytes\n<!-- /AGENT_MAP -->"
    const guide = render(RUN_CLUB, `${GENERATED_MARKER}\n\nold text\n\n${map}\n\nmore old text\n`)
    assert.ok(guide.includes(`\n\n${map}\n\n`))
    assert.doesNotMatch(guide, /old text/)
    assert.match(render(RUN_CLUB), /<!-- AGENT_MAP:v1 -->\n<!-- \/AGENT_MAP -->/)
})

test("a project's own AGENTS.md is never overwritten; a generated one follows its config", () => {
    const own = "# Our guide\n\nHand-written.\n"
    const ownRoot = fixture("own", RUN_CLUB, own)
    assert.equal(writeAgentsMd(ownRoot), "owned")
    assert.equal(readFileSync(path.join(ownRoot, "AGENTS.md"), "utf8"), own)

    const root = fixture("generated", RUN_CLUB)
    assert.equal(writeAgentsMd(root), "changed")
    assert.equal(writeAgentsMd(root), "unchanged")
    writeFileSync(
        path.join(root, "repobot.deploy.json"),
        JSON.stringify({ ...RUN_CLUB, capabilities: ["DATABASE"] }),
    )
    assert.equal(writeAgentsMd(root), "changed")
    assert.doesNotMatch(readFileSync(path.join(root, "AGENTS.md"), "utf8"), /## Email/)
})

test("a scaffold command that changes the manifest regenerates the guide in the same command", () => {
    const root = fixture("scaffold", RUN_CLUB)
    writeAgentsMd(root)
    const project = new Project(root)
    writeDeployManifest(project, { ...RUN_CLUB, capabilities: [...RUN_CLUB.capabilities, "JOBS"] })
    assert.deepEqual(
        project.files.map((file) => [file.path, file.change]),
        [
            ["repobot.deploy.json", "edited"],
            ["AGENTS.md", "edited"],
        ],
    )
    assert.match(readFileSync(path.join(root, "AGENTS.md"), "utf8"), /- `jobs`: /)

    const ownRoot = fixture("scaffold-own", RUN_CLUB, "# Ours\n")
    const ownProject = new Project(ownRoot)
    writeDeployManifest(ownProject, { ...RUN_CLUB, capabilities: ["JOBS"] })
    assert.equal(readFileSync(path.join(ownRoot, "AGENTS.md"), "utf8"), "# Ours\n")
})

// Kernel only: in a project (it has a manifest) the platform may change the
// manifest first, and a project's own AGENTS.md is not the generator's.
const kernelCheckout = !existsSync(path.join(repoRoot, "repobot.deploy.json")) && ownsAgentsMd(repoRoot)
test(
    "the kernel's committed AGENTS.md is the generator's output",
    { skip: !kernelCheckout && "not the kernel checkout" },
    () => {
        assert.equal(
            readFileSync(path.join(repoRoot, "AGENTS.md"), "utf8"),
            renderAgentsMd(readInputs(repoRoot)),
        )
    },
)

test("the renderer the platform vendors imports nothing but the cards and the xcconfig reader", () => {
    const lib = path.join(repoRoot, "scripts/lib")
    const imports = (file) =>
        [...readFileSync(path.join(lib, file), "utf8").matchAll(/^import .* from "([^"]+)"/gm)].map(
            (m) => m[1],
        )
    assert.deepEqual(imports("agents-md-render.mjs"), ["./agent-cards.mjs", "./xcconfig.mjs"])
    assert.deepEqual(imports("agent-cards.mjs"), [])
    assert.deepEqual(imports("xcconfig.mjs"), [])
})

test("the scaffold loads the generator only if it is there; a broken generator still fails loudly", async () => {
    const dir = path.join(scratch, "optional-import")
    mkdirSync(dir, { recursive: true })
    const href = (file) => new URL(`file://${path.join(dir, file)}`).href
    assert.equal(await optionalImport(href("absent.mjs")), undefined)
    writeFileSync(path.join(dir, "broken.mjs"), "export const = ;\n")
    await assert.rejects(optionalImport(href("broken.mjs")), SyntaxError)
    writeFileSync(path.join(dir, "throws.mjs"), 'throw new Error("boom")\n')
    await assert.rejects(optionalImport(href("throws.mjs")), /boom/)
    writeFileSync(path.join(dir, "ok.mjs"), "export const value = 1\n")
    assert.equal((await optionalImport(href("ok.mjs"))).value, 1)
})

test("an agent reads only what it uses: the list, each card's section index and each section stay under their caps", () => {
    const configs = [
        { ...readInputs(repoRoot), kernel: true }, // the kernel checkout: every capability, both phones
        {
            ...readInputs(
                fixture("caps-web", { ...RUN_CLUB, platforms: ["WEB"], authMethods: ["password"] }),
            ),
            kernel: true,
        },
    ]
    for (const inputs of configs) {
        const list = renderCardIndex(inputs)
        assert.ok(
            list.length <= MAX_LIST_CHARS,
            `card list: ${list.length} characters, over ${MAX_LIST_CHARS}`,
        )
        for (const name of CARD_NAMES) {
            const index = renderCardSections(name, inputs)
            assert.ok(
                index.length <= MAX_INDEX_CHARS,
                `${name} index: ${index.length} characters, over ${MAX_INDEX_CHARS}`,
            )
            const sections = cardSections(name, inputs)
            assert.ok(sections.length > 0, `${name}: no sections`)
            assert.equal(
                new Set(sections.map((part) => part.name)).size,
                sections.length,
                `${name}: a section name twice`,
            )
            for (const part of sections) {
                assert.match(
                    part.name,
                    /^[a-z][a-z-]*$/,
                    `${name} ${part.name}: section names are lowercase words`,
                )
                const text = renderCardSection(name, part.name, inputs)
                assert.ok(
                    text.length <= MAX_SECTION_CHARS,
                    `${name} ${part.name}: ${text.length} characters, over ${MAX_SECTION_CHARS}`,
                )
                assert.ok(
                    index.includes(`\`${part.name}\`: ${part.about}`),
                    `${name} ${part.name}: not in the index`,
                )
                assert.ok(
                    renderCard(name, inputs).includes(part.lines.join("\n")),
                    `${name} ${part.name}: not in the whole card`,
                )
            }
        }
    }
})

test("the guide carries each applicable card's summary, from the card itself", () => {
    const inputs = readInputs(fixture("summaries", RUN_CLUB))
    const guide = renderAgentsMd(inputs)
    const phones = ["IOS", "ANDROID"]
    for (const card of CARDS) {
        const first = card.summary(inputs, phones)[0]
        // No summary: reached from another card (live-game from live), never from the guide.
        if (first === undefined) continue
        const applies = card.when(inputs, new Set(RUN_CLUB.capabilities))
        assert.equal(guide.includes(first), applies, `${card.name}: summary ${applies ? "missing" : "shown"}`)
        // The whole card starts with the same summary: one text, two renderings.
        assert.ok(renderCard(card.name, inputs).includes(first))
    }
    // Run club declares no LIVE or STORAGE: their cards stay out of its guide.
    assert.doesNotMatch(guide, /`live`:|`files`:/)
})

test("a card follows the project's config", () => {
    const webOnly = readInputs(
        fixture("web-only", { ...RUN_CLUB, platforms: ["WEB"], authMethods: ["email-code"] }),
    )
    assert.doesNotMatch(renderCard("app-config", webOnly), /Config\.local\.plist|```swift|```kotlin/)
    assert.doesNotMatch(renderCard("live", webOnly), /```swift|```kotlin/)
    assert.doesNotMatch(renderCard("auth", webOnly), /min \d+ chars/)
    const phones = readInputs(fixture("phones", RUN_CLUB))
    assert.match(renderCard("auth", phones), /Password \(min \d+ chars\)/)
    assert.match(renderCard("app-config", phones), /Config\.local\.plist/)
})

test("--card prints the list, a card's section index or one section, and exits 2 for an unknown card or section", () => {
    const script = path.join(repoRoot, "scripts/agents-md.mjs")
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" })
    const inputs = readInputs(repoRoot)
    const auth = run("--card", "auth")
    assert.equal(auth.status, 0)
    assert.equal(auth.stdout, renderCardSections("auth", inputs))
    assert.match(auth.stdout, /- `test-users`: /)
    const section = run("--card", "auth", "test-users")
    assert.equal(section.status, 0)
    assert.equal(section.stdout, renderCardSection("auth", "test-users", inputs))
    assert.match(section.stdout, /auth\.createTestUser/)
    const index = run("--card")
    assert.equal(index.status, 0)
    for (const name of CARD_NAMES) assert.match(index.stdout, new RegExp(`\`${name}\`: `))
    const unknown = run("--card", "nope")
    assert.equal(unknown.status, 2)
    assert.match(unknown.stderr, /Cards: auth/)
    // A guessed name points at the nearest real command (a shell that kept "files server" as one argument, a synonym).
    for (const [guess, nearest] of [
        ["files server", "`spaceboy api files server`"],
        ["uploads", "`spaceboy api files uploads`"],
        ["storage", "`spaceboy api files`"],
        ["file", "`spaceboy api files`"],
        ["email", "`spaceboy api mail`"],
        ["login", "`spaceboy api auth`"],
    ]) {
        const miss = run("--card", guess)
        assert.equal(miss.status, 2)
        assert.ok(miss.stderr.includes(`Did you mean ${nearest}`), `${guess}: ${miss.stderr}`)
    }
    const noSection = run("--card", "auth", "nope")
    assert.equal(noSection.status, 2)
    assert.match(noSection.stderr, /Sections: caller, test-users/)
})
