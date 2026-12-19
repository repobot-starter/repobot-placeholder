#!/usr/bin/env node
// Smoke test of the DEPLOYED web app in a real browser, signed in as a test
// persona from spaceboy.verify.json. Extend it with your own steps instead of
// writing a Playwright harness from scratch.
//
//   npm run e2e:web                                   # / as persona "member"
//   npm run e2e:web -- --page /runs --api /api/runs   # a page and an API call
//   npm run e2e:web -- --steps e2e/club.mjs           # your own steps
//
// Options: --url <site> (default: `spaceboy url /`), --persona <name>
// (default member), --anonymous, --page <path> (repeatable), --api <path>
// (repeatable, GET with the persona's Bearer token), --steps <file.mjs>,
// --headed. Screenshots go to .e2e/. Exit 1 on any failure.
//
// A steps file exports a default async function that gets
// { page, base, token, runId, api(path, init), openAs(persona, path), check(ok, what) }.
// Prefix the data it creates with runId: other runs share the deployed app.
//
// Browser: playwright-core (already installed) drives a Chromium it finds in
// the Playwright cache or a local Chrome; otherwise it says how to get one.

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SESSION_KEY = "base.builtinAuthSession" // web/core/src/Auth/BuiltinAuthClient.ts

function parseArgs(argv) {
    const options = { persona: "member", pages: [], apis: [], anonymous: false, headed: false }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        const value = () => {
            const next = argv[++i]
            if (next === undefined) throw new Error(`${arg} needs a value`)
            return next
        }
        if (arg === "--url") options.url = value()
        else if (arg === "--persona") options.persona = value()
        else if (arg === "--page") options.pages.push(value())
        else if (arg === "--api") options.apis.push(value())
        else if (arg === "--steps") options.steps = value()
        else if (arg === "--anonymous") options.anonymous = true
        else if (arg === "--headed") options.headed = true
        else throw new Error(`Unknown option ${arg}. See the header of scripts/e2e-web.mjs.`)
    }
    if (options.pages.length === 0) options.pages.push("/")
    return options
}

function spaceboy(args) {
    return execFileSync("spaceboy", args, {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
    })
}

function personaToken(persona) {
    const session = JSON.parse(spaceboy(["app", "signin", "--persona", persona, "--json"]))
    return session.accessToken
}

function loadChromium() {
    for (const from of [repoRoot, path.join(repoRoot, "firebase", "functions")]) {
        try {
            return createRequire(path.join(from, "package.json"))("playwright-core").chromium
        } catch {
            // try the next workspace
        }
    }
    throw new Error("playwright-core is not installed. Run: npm ci")
}

function findBrowser(chromium) {
    if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH
    try {
        const bundled = chromium.executablePath()
        if (bundled && existsSync(bundled)) return bundled
    } catch {
        // no bundled browser for this playwright-core version
    }
    const cache =
        process.env.PLAYWRIGHT_BROWSERS_PATH ??
        (process.platform === "darwin"
            ? path.join(os.homedir(), "Library", "Caches", "ms-playwright")
            : path.join(os.homedir(), ".cache", "ms-playwright"))
    const shells = existsSync(cache)
        ? readdirSync(cache)
              .filter((name) => /^chromium(_headless_shell)?-\d+$/.test(name))
              .sort((a, b) => Number(b.split("-").pop()) - Number(a.split("-").pop()))
        : []
    for (const dir of shells) {
        for (const rel of [
            "chrome-headless-shell-mac-arm64/chrome-headless-shell",
            "chrome-headless-shell-mac-x64/chrome-headless-shell",
            "chrome-headless-shell-linux64/chrome-headless-shell",
            "chrome-mac/headless_shell",
            "chrome-linux/headless_shell",
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
            "chrome-linux64/chrome",
            "chrome-linux/chrome",
        ]) {
            if (existsSync(path.join(cache, dir, rel))) return path.join(cache, dir, rel)
        }
    }
    for (const candidate of [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/google-chrome",
    ]) {
        if (existsSync(candidate)) return candidate
    }
    throw new Error(
        "No Chromium found. Run: npx playwright-core install --only-shell chromium (or set CHROMIUM_PATH).",
    )
}

async function main() {
    const options = parseArgs(process.argv.slice(2))
    const base = (options.url ?? process.env.SITE_URL ?? spaceboy(["url", "/"]).trim()).replace(/\/+$/, "")
    const runId = `e2e-${Date.now().toString(36)}`
    const failures = []
    const check = (ok, what) => {
        console.log(`${ok ? "ok  " : "FAIL"} ${what}`)
        if (!ok) failures.push(what)
        return ok
    }
    const tokens = new Map()
    const tokenFor = (persona) => {
        if (!tokens.has(persona)) tokens.set(persona, personaToken(persona))
        return tokens.get(persona)
    }
    const token = options.anonymous ? undefined : tokenFor(options.persona)
    console.log(
        `site ${base}  as ${options.anonymous ? "anonymous" : `persona ${options.persona}`}  run ${runId}`,
    )

    const api = async (apiPath, init = {}) => {
        const headers = { ...(init.headers ?? {}) }
        if (token && !("Authorization" in headers)) headers.Authorization = `Bearer ${token}`
        if (init.body !== undefined && typeof init.body !== "string") {
            headers["Content-Type"] = "application/json"
            init = { ...init, body: JSON.stringify(init.body) }
        }
        const response = await fetch(base + apiPath, { ...init, headers })
        const text = await response.text()
        let json
        try {
            json = JSON.parse(text)
        } catch {
            json = undefined
        }
        return { status: response.status, json, text }
    }
    for (const apiPath of options.apis) {
        const { status, text } = await api(apiPath)
        check(status < 400, `GET ${apiPath} -> ${status} ${text.slice(0, 160).replace(/\s+/g, " ")}`)
    }

    const chromium = loadChromium()
    const browser = await chromium.launch({
        headless: !options.headed,
        executablePath: findBrowser(chromium),
    })
    const shots = path.join(repoRoot, ".e2e")
    mkdirSync(shots, { recursive: true })
    const openAs = async (persona, pagePath) => {
        const context = await browser.newContext()
        const sessionToken = persona === undefined ? undefined : tokenFor(persona)
        if (sessionToken !== undefined) {
            // The starter web client's stored session; a test session has no refresh token.
            await context.addInitScript(
                ([key, value]) => localStorage.setItem(key, value),
                [
                    SESSION_KEY,
                    JSON.stringify({
                        accessToken: sessionToken,
                        refreshToken: "",
                        expiresAt: Date.now() + 14 * 60_000,
                    }),
                ],
            )
        }
        const page = await context.newPage()
        page.on("pageerror", (error) => check(false, `page error on ${pagePath}: ${error.message}`))
        const response = await page.goto(base + pagePath, { waitUntil: "networkidle" })
        check((response?.status() ?? 0) < 400, `open ${pagePath} -> ${response?.status()}`)
        return page
    }
    try {
        let page
        for (const pagePath of options.pages) {
            page = await openAs(options.anonymous ? undefined : options.persona, pagePath)
            const testIds = await page.$$eval("[data-testid]", (nodes) => nodes.map((n) => n.dataset.testid))
            const shot = path.join(
                shots,
                `${pagePath.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "") || "home"}.png`,
            )
            await page.screenshot({ path: shot, fullPage: true })
            console.log(
                `     "${await page.title()}"  testids: ${testIds.slice(0, 20).join(", ") || "(none)"}  shot: ${path.relative(repoRoot, shot)}`,
            )
        }
        if (options.steps !== undefined) {
            const steps = await import(pathToFileURL(path.resolve(options.steps)).href)
            await steps.default({ page, base, token, runId, api, openAs, check, browser })
        }
    } catch (error) {
        check(false, error instanceof Error ? error.message.split("\n")[0] : String(error))
    } finally {
        await browser.close()
    }
    console.log(failures.length === 0 ? "e2e passed" : `e2e failed: ${failures.length} check(s)`)
    process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
})
