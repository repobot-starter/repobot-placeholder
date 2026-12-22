// The AGENTS.md renderer: a pure function of a project's config, with no
// imports beyond the xcconfig reader and the cards, so the platform can
// vendor these three files byte for byte and regenerate AGENTS.md in the same commit as a
// server-side manifest change (the platform's sync script copies them;
// never edit the platform's copy). scripts/agents-md.mjs is the
// filesystem wrapper and CLI.

import { cardLines, MAX_LINE_CHARS, phonesOf, renderCoreCards } from "./agent-cards.mjs"
import { DEFAULT_SCHEME, readXcconfig, XCCONFIG } from "./xcconfig.mjs"

export const AGENTS_FILE = "AGENTS.md"
export const GENERATED_MARKER =
    "<!-- Generated from repobot.deploy.json by scripts/agents-md.mjs: edit those, not this. -->"
/**
 * The guide's budget is one fixed number: the whole generated AGENTS.md is at
 * most MAX_GUIDE_CHARS (about 2,000 tokens; markdown with code runs about 2.5
 * characters per token, measured on an agent transcript). It is a fixed
 * core (header, pack map, build loop, auth and test users, phones, rules) of
 * at most MAX_CORE_CHARS (so the core plus all 13 capability lines fit) plus one line of at most MAX_LINE_CHARS
 * (agent-cards.mjs) per capability. A new card adds a line; it never means
 * trimming another.
 */
export const MAX_GUIDE_CHARS = 5000
export const MAX_CORE_CHARS = 3557

/** The pack map section's markers: a cross-repo contract (compose, the platform's brief, publish gate and template flip). */
export const MAP_OPEN = "<!-- AGENT_MAP:v1 -->"
export const MAP_CLOSE = "<!-- /AGENT_MAP -->"
const PASSWORD_SOURCE = "firebase/functions/src/Services/Identity/BuiltinAuth/BuiltinAuthService.ts"
/** Every file the renderer reads. */
export const AGENTS_MD_INPUTS = ["repobot.deploy.json", XCCONFIG, PASSWORD_SOURCE, "AGENTS.md"]

/** Every capability a card exists for, in the order the guide lists them. */
export const ALL_CAPABILITIES = [
    "AUTH",
    "DATABASE",
    "EMAIL",
    "LIVE",
    "JOBS",
    "STORAGE",
    "PAYMENTS",
    "PUSH",
    "AI",
    "DOCUMENTS",
    "WORKER",
]
const PHONES = ["IOS", "ANDROID"]

/**
 * What the guide is made from. `read(path)` answers a checkout file's text or
 * undefined; only AGENTS_MD_INPUTS are read. No manifest means the kernel
 * checkout itself: it documents every capability and both phones.
 */
export function inputsFrom(read) {
    const manifestText = read("repobot.deploy.json")
    const manifest = manifestText === undefined ? undefined : JSON.parse(manifestText)
    const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : [])
    const password = /const MIN_PASSWORD_LENGTH = (\d+)/.exec(read(PASSWORD_SOURCE) ?? "")
    const xcconfig = read(XCCONFIG)
    const existing = read(AGENTS_FILE)
    return {
        kernel: manifest === undefined,
        capabilities: manifest === undefined ? [...ALL_CAPABILITIES] : strings(manifest.capabilities),
        authMethods:
            manifest === undefined ? ["email-code", "password", "anonymous"] : strings(manifest.authMethods),
        // Absent `platforms` is web only, as check-all.sh and the platform read it.
        platforms: manifest === undefined ? ["WEB", ...PHONES] : ["WEB", ...strings(manifest.platforms)],
        apiRoutes: (Array.isArray(manifest?.apiRoutes) ? manifest.apiRoutes : []).filter(
            (route) => typeof route?.path === "string" && typeof route?.function === "string",
        ),
        minPasswordLength: password === null ? undefined : Number(password[1]),
        scheme: (xcconfig === undefined ? undefined : readXcconfig(xcconfig, "APP_SCHEME")) ?? DEFAULT_SCHEME,
        agentMap: existing === undefined ? undefined : extractAgentMap(existing),
    }
}

/** The AGENT_MAP block, markers included, or undefined when there is none. */
export function extractAgentMap(source) {
    const openAt = source.indexOf(MAP_OPEN)
    if (openAt === -1) return undefined
    const closeAt = source.indexOf(MAP_CLOSE, openAt)
    if (closeAt === -1) throw new Error(`${AGENTS_FILE} has ${MAP_OPEN} but no ${MAP_CLOSE}`)
    return source.slice(openAt, closeAt + MAP_CLOSE.length)
}

/** The guide. A pure function of its inputs: the same inputs give the same bytes. */
export function renderAgentsMd(inputs) {
    const has = new Set(inputs.capabilities.map((value) => value.toUpperCase()))
    const phones = phonesOf(inputs)
    const declared = [
        ...ALL_CAPABILITIES.filter((capability) => has.has(capability)),
        ...[...has]
            .filter(
                (capability) =>
                    !ALL_CAPABILITIES.includes(capability) &&
                    !PHONES.includes(capability) &&
                    capability !== "WEB",
            )
            .sort(),
    ]
    const apps = [
        "web `web/app/`",
        ...(phones.includes("IOS") ? ["iPhone `ios/`"] : []),
        ...(phones.includes("ANDROID") ? ["Android `android/`"] : []),
    ]
    const parts = [
        GENERATED_MARKER,
        "# Agent guide",
        `One backend (Postgres, TypeScript in \`firebase/functions/\`, no Firebase) for ${apps.join(", ")}. ` +
            (inputs.kernel
                ? "Kernel checkout: all cards."
                : `Declared in \`repobot.deploy.json\`: ${declared.join(", ") || "nothing"}.`),
        inputs.agentMap ?? `${MAP_OPEN}\n${MAP_CLOSE}`,
        buildLoop(),
        ...renderCoreCards(inputs),
        phones.length > 0
            ? phoneCard(inputs, phones)
            : "## Phones\n\nOff: `spaceboy platforms enable ios` (or `android`); `ios/` and `android/` exist.",
        filesYouOwn(phones),
        [
            "## Capabilities: `spaceboy api <card> [section]`",
            "",
            ...capabilityLines(inputs),
        ].join("\n"),
        rules(),
    ]
    return `${parts.join("\n\n")}\n`
}

/** The guide's capability lines, each at most MAX_LINE_CHARS: one per card that applies. */
export function capabilityLines(inputs) {
    return cardLines(inputs)
}

function buildLoop() {
    return [
        "## Build loop",
        "",
        "```bash",
        'spaceboy add table runs --columns "title:text, km:integer" --domain Runs',
        'spaceboy add endpoint runs --path "/api/**"',
        "spaceboy add job remind --every 1d --at 03:00 --domain Runs",
        'npm run check && git add -A && git commit -m "..."',
        "spaceboy push --no-wait --json",
        "spaceboy deploys wait <id> --json  # 0 = live",
        "spaceboy app verify; spaceboy logs",
        "```",
        "",
        "GraphQL: `spaceboy api data graphql`.",
    ].join("\n")
}

function phoneCard(inputs, phones) {
    return [
        "## Phones",
        "",
        'Extend in place; rename: `spaceboy app rename "Rec Club"`.',
        "",
        "```bash",
        ...(phones.includes("IOS")
            ? [
                  `xcodebuild -project ios/App.xcodeproj -scheme ${inputs.scheme} -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`,
              ]
            : []),
        ...(phones.includes("ANDROID") ? ["cd android && ./gradlew assembleDebug"] : []),
        "```",
        "",
        "Starter types share your module: prefix yours." +
            (phones.includes("IOS")
                ? " TestFlight: `spaceboy integrations apple connect`; App Store submission is the person's."
                : ""),
    ].join("\n")
}

/** Where the agent's own code goes, so it never searches the tree: the rest is the starter's, answered by cards. */
function filesYouOwn(phones) {
    const screens = [
        ...(phones.includes("IOS") ? ["`ios/App/AppNav.swift`"] : []),
        ...(phones.includes("ANDROID") ? ["`AppNav.kt`"] : []),
    ]
    return [
        "## Files you own",
        "",
        "- `src/Services/<Domain>/`, `src/CloudFunctions/`, `web/app/src/View/<Area>/`; pages: `web/app/src/Config/Router.ts`" +
            (screens.length > 0 ? `; screens: ${screens.join(", ")}.` : "."),
        "- `src/` is `firebase/functions/src/`. The rest is the starter's: read its card.",
    ].join("\n")
}

function rules() {
    return [
        "## Rules",
        "",
        "- Services own the database; deny by default. Column change or rename: two pushes (`spaceboy api data migrations`).",
        "- Never hand-build what a kernel provides or put secrets in git or `VITE_` variables.",
        "- Never edit generated code, `<ia:...>` blocks, `.pristine-manifest.json` folders or `packs/`. Spaceboy was Repobot: keep `repobot.*` names.",
        "- Production: `npm run check:all`, `npm test`, `spaceboy deploy --target production`. Stuck: `spaceboy feedback`.",
        "- Browser workspace: write for the app's owner, not for an engineer, never internal mechanics; " +
            "you have an image generation tool; sign-in methods: propose the card and stop.",
    ].join("\n")
}

/** True when AGENTS.md is generated (or absent), so the generator may write it. */
export function isGenerated(source) {
    // Any first line naming this script, so rewording the marker never strands a generated file.
    const first = source?.split("\n", 1)[0] ?? ""
    return (
        source === undefined ||
        (first.startsWith("<!-- Generated") && first.includes("scripts/agents-md.mjs"))
    )
}


/** `agentsSource` with `map` in its AGENT_MAP section: replaced in place, or inserted under the H1. */
export function stampAgentMap(agentsSource, map) {
    const openAt = agentsSource.indexOf(MAP_OPEN)
    if (openAt !== -1) {
        const closeAt = agentsSource.indexOf(MAP_CLOSE, openAt)
        if (closeAt === -1) {
            throw new Error(`AGENTS.md has ${MAP_OPEN} but no ${MAP_CLOSE}`)
        }
        return agentsSource.slice(0, openAt) + map + agentsSource.slice(closeAt + MAP_CLOSE.length)
    }
    const lines = agentsSource.split("\n")
    lines.splice(2, 0, `<!-- prettier-ignore-start -->\n${map}\n<!-- prettier-ignore-end -->\n`)
    return lines.join("\n")
}
