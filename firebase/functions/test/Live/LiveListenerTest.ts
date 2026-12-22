import { expect } from "chai"
import type pg from "pg"
import {
    attachLiveListener,
    LIVE_RECHECK_MS,
    liveDeliveryOk,
    liveOffReason,
    resetLiveListenerForTests,
} from "../../src/Services/Live/LiveListener.js"

/**
 * The live-off state: a failed start-up self-check turns live off, and a
 * passing recheck (at most once a minute) turns it back on. Delivery on
 * committed writes: test/Committed/LiveTablesSpec.ts.
 */
describe("Live listener: off and back on", function () {
    const saved = { ...process.env }

    beforeEach(function () {
        resetLiveListenerForTests()
        process.env.LIVE_URL = "https://relay.test"
        process.env.LIVE_PUBLISH_KEY = `lp1.${Buffer.from("spec-env").toString("base64url")}.secret`
        process.env.LIVE_TICKET_KEY = "ticket-key"
        process.env.LIVE_LISTEN_IN_TESTS = "1"
    })

    afterEach(function () {
        resetLiveListenerForTests()
        for (const name of ["LIVE_URL", "LIVE_PUBLISH_KEY", "LIVE_TICKET_KEY", "LIVE_LISTEN_IN_TESTS"]) {
            if (saved[name] === undefined) delete process.env[name]
            else process.env[name] = saved[name]
        }
    })

    it("turns live back on when a recheck passes after a failed start-up check", async function () {
        const results = [
            { ok: false as const, reason: "a test notification did not come back" },
            { ok: true as const },
        ]
        let checks = 0
        const pool = { on: () => pool } as unknown as pg.Pool
        const errors: unknown[] = []
        const original = { error: console.error, warn: console.warn }
        console.error = (...args: unknown[]) => errors.push(args)
        console.warn = () => undefined
        try {
            attachLiveListener(pool, async () => results[Math.min(checks++, results.length - 1)]!)
            const start = Date.now()
            expect(await liveDeliveryOk(start)).to.equal(false)
            expect(liveOffReason()).to.match(/did not come back/)
            // Within the minute: no recheck.
            expect(await liveDeliveryOk(start + 1_000)).to.equal(false)
            expect(checks).to.equal(1)
            // After it: the recheck passes and live is on, and stays on.
            expect(await liveDeliveryOk(start + LIVE_RECHECK_MS + 1)).to.equal(true)
            expect(checks).to.equal(2)
            expect(liveOffReason()).to.equal(undefined)
            expect(await liveDeliveryOk(start + LIVE_RECHECK_MS + 2)).to.equal(true)
            expect(errors.length).to.be.greaterThan(0)
        } finally {
            console.error = original.error
            console.warn = original.warn
        }
    })

    it("stays off while rechecks fail", async function () {
        let checks = 0
        const pool = { on: () => pool } as unknown as pg.Pool
        const original = console.error
        console.error = () => undefined
        try {
            attachLiveListener(pool, async () => {
                checks++
                return { ok: false as const, reason: "a pooler" }
            })
            const start = Date.now()
            expect(await liveDeliveryOk(start)).to.equal(false)
            expect(await liveDeliveryOk(start + LIVE_RECHECK_MS + 1)).to.equal(false)
            expect(checks).to.equal(2)
        } finally {
            console.error = original
        }
    })
})
