// scripts/ci/ios-launch-smoke.sh decides "still running" from the
// simulator's launchctl listing. Piped straight into `grep -q` under
// `set -o pipefail`, a long listing failed the check for a running app:
// grep exits at the first match, launchctl dies of SIGPIPE, and the pipeline
// reports failure. app_running is run here against a stub `xcrun` that
// prints a listing far larger than a pipe buffer.
//
// Run: node --test scripts/ios-launch-smoke.test.mjs
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ci", "ios-launch-smoke.sh")

function appRunning(bundleId) {
    const bin = mkdtempSync(path.join(tmpdir(), "ios-launch-smoke-"))
    try {
        // The match comes first, then ~2 MB more: grep -q stops reading at once.
        writeFileSync(
            path.join(bin, "xcrun"),
            '#!/bin/bash\necho "123 0 UIKitApplication:com.example.app[1a2b]"\n' +
                'for i in $(seq 1 40000); do echo "- 0 com.apple.some.daemon.number.$i.with.a.long.label"; done\n',
        )
        chmodSync(path.join(bin, "xcrun"), 0o755)
        return spawnSync(
            "bash",
            ["-c", `set -euo pipefail; source "${script}"; app_running SIM-UDID "${bundleId}"`],
            { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" },
        ).status
    } finally {
        rmSync(bin, { recursive: true, force: true })
    }
}

test("a running app is found in a long launchctl listing under pipefail", () => {
    assert.equal(appRunning("com.example.app"), 0)
})

test("an app that is not running is reported as not running", () => {
    assert.notEqual(appRunning("com.example.missing"), 0)
})

test("the old pipeline fails on the same listing (the regression this guards)", () => {
    const listing =
        'echo "123 0 UIKitApplication:com.example.app[1a2b]"; for i in $(seq 1 40000); do echo "- 0 com.apple.daemon.$i.with.a.long.label"; done'
    const run = spawnSync("bash", ["-c", `set -o pipefail; { ${listing}; } | grep -qF com.example.app`])
    assert.notEqual(run.status, 0)
})
