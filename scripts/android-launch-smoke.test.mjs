// scripts/ci/android-launch-smoke.sh must fail on OUR app's crash only: another
// app crashing on the emulator (Gmail did, in #126) is not ours, and a crash
// of ours must not be lost in that noise. own_crash is the script's matcher.
//
// Run: node --test scripts/android-launch-smoke.test.mjs
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ci", "android-launch-smoke.sh")
const PKG = "com.baseapp.android.dev"

const crash = (pkg) =>
    [
        "12-22 10:00:01.000  1234  1234 E AndroidRuntime: FATAL EXCEPTION: main",
        `12-22 10:00:01.000  1234  1234 E AndroidRuntime: Process: ${pkg}, PID: 1234`,
        "12-22 10:00:01.000  1234  1234 E AndroidRuntime: java.lang.IllegalStateException: boom",
        "12-22 10:00:01.000  1234  1234 E AndroidRuntime: \tat com.example.Main.onCreate(Main.kt:12)",
    ].join("\n")
const noise =
    "12-22 10:00:00.000   500   500 I ActivityManager: Start proc\n12-22 10:00:02.000   500   500 I chatty: ok"

// Exit status of the matcher: 0 means a crash of ours was found (the check fails).
const found = (log) =>
    spawnSync("bash", ["-c", `set -euo pipefail; source "${script}"; own_crash ${PKG}`], {
        input: log,
        encoding: "utf8",
    }).status === 0

test("our app's crash is found", () => assert.equal(found(`${noise}\n${crash(PKG)}\n${noise}\n`), true))
test("our crash is found behind another app's crash", () =>
    assert.equal(found(`${crash("com.google.android.gm")}\n${noise}\n${crash(PKG)}\n`), true))
test("another package's crash does not fail the check", () =>
    assert.equal(found(`${noise}\n${crash("com.google.android.gm")}\n${noise}\n`), false))
test("a package that only shares our prefix is not ours", () =>
    assert.equal(found(`${crash(`${PKG}.other`)}\n`), false))
test("no crash passes", () => assert.equal(found(`${noise}\n`), false))
