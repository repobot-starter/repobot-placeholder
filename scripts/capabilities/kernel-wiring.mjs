// Kernel wiring check (warnings only): files a kernel refresh never replaces
// that must stay thin for kernel changes to reach the project. A project
// that kept its own copy through `spaceboy kernel upgrade` (contract v14)
// learns here what to change. Kernel-owned (scripts/capabilities is a
// refresh-managed surface); run by `npm run check` and `npm run check:all`.
//
// Usage:
//   node scripts/capabilities/kernel-wiring.mjs [repoRoot]   # prints warnings, always exits 0

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const CHECKS = [
    {
        file: "firebase/functions/src/CloudFunctions/Auth.ts",
        ok: (source) => /from\s+["'][^"']*Services\/Identity\/BuiltinAuth\/AuthHttpApi\.js["']/.test(source),
        message:
            'is not a re-export of the kernel\'s auth API, so kernel auth fixes do not reach it: make it `export * from "../Services/Identity/BuiltinAuth/AuthHttpApi.js"` and move your own routes to your own module.',
    },
    {
        file: "firebase/functions/test/Mail/EmailSamples.ts",
        ok: (source) => /from\s+["'][^"']*Services\/Mail\/MailSamples\.js["']/.test(source),
        message:
            'is not a re-export of the kernel\'s email samples, so a new kernel email breaks the type check: make it `export * from "../../src/Services/Mail/MailSamples.js"` and keep your samples in appMailSamples (AppMailTemplates.ts).',
    },
    {
        file: "firebase/functions/src/Graphql/GraphqlServer.ts",
        ok: (source) => /new\s+GraphqlRequestContext\([^)]*headers\s*:\s*req\.headers/.test(source),
        message:
            "does not pass the request's headers to the GraphQL context, so live tickets are native-only and no browser page can open them: use `new GraphqlRequestContext(principal, { headers: req.headers })`.",
    },
    {
        // Only for projects that declare the background worker (docs/worker.md).
        file: "firebase/functions/src/index.ts",
        when: (repoRoot) => declaresCapability(repoRoot, "WORKER"),
        ok: (source) => /\bexport\s+const\s+worker__request__api\b/.test(source),
        message:
            "does not export worker__request__api, so the project declares WORKER but deploys no worker for the platform to run: add the kernel's export (docs/worker.md, or `spaceboy kernel upgrade`).",
    },
    {
        file: "firebase/functions/src/CloudFunctions/Worker.ts",
        ok: (source) => /from\s+["'][^"']*Services\/Worker\/WorkerHttpApi\.js["']/.test(source),
        message:
            'is not a re-export of the kernel\'s worker API, so kernel worker fixes do not reach it: make it `export * from "../Services/Worker/WorkerHttpApi.js"` and register tasks in Services/Worker/WorkerTasks.ts.',
    },
]

/** Whether the project's repobot.deploy.json lists the capability (false when it cannot be read). */
function declaresCapability(repoRoot, capability) {
    try {
        const manifest = JSON.parse(readFileSync(path.join(repoRoot, "repobot.deploy.json"), "utf8"))
        return Array.isArray(manifest.capabilities) && manifest.capabilities.includes(capability)
    } catch {
        return false
    }
}

/** One line per kernel wiring problem in the project at `repoRoot` (empty when wired). */
export function kernelWiringWarnings(repoRoot) {
    const warnings = []
    for (const check of CHECKS) {
        const target = path.join(repoRoot, check.file)
        if (!existsSync(target)) continue
        if (check.when && !check.when(repoRoot)) continue
        if (!check.ok(readFileSync(target, "utf8"))) warnings.push(`${check.file} ${check.message}`)
    }
    return warnings
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const repoRoot = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
    for (const warning of kernelWiringWarnings(repoRoot)) {
        console.warn(`[kernel-wiring] warning: ${warning}`)
    }
}
