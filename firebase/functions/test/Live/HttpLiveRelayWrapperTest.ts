import { expect } from "chai"
import {
    DISCONNECT_ATTEMPTS,
    HttpLiveRelayWrapper,
    LIVE_FREE_MAX_DATA_BYTES,
} from "../../src/DependencyWrappers/LiveRelayWrapper/HttpLiveRelayWrapper.js"

const target = { url: "https://relay.test", publishKey: "lpk_test" }

function refusal(status: number, code: string): Response {
    return new Response(JSON.stringify({ error: { code } }), { status })
}

describe("HttpLiveRelayWrapper", function () {
    let errors: string[]
    let warnings: string[]
    let originalError: typeof console.error
    let originalWarn: typeof console.warn

    beforeEach(function () {
        errors = []
        warnings = []
        originalError = console.error
        originalWarn = console.warn
        console.error = (message: string) => errors.push(message)
        console.warn = (message: string) => warnings.push(message)
    })

    afterEach(function () {
        console.error = originalError
        console.warn = originalWarn
    })

    it("publishes table signals as batches of at most 100, logging refused ones as a limit", async function () {
        const bodies: { publishes: { topic: string }[] }[] = []
        const relay = new HttpLiveRelayWrapper(async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as { publishes: { topic: string }[] }
            bodies.push(body)
            return new Response(
                JSON.stringify({
                    delivered: 0,
                    results: body.publishes.map((one, index) =>
                        index === 0
                            ? { topic: one.topic, refused: "publish_rate_limited" }
                            : { topic: one.topic, delivered: 0 },
                    ),
                }),
                { status: 200 },
            )
        })
        await relay.publishBatch(
            target,
            Array.from({ length: 150 }, (_, index) => `rides:r:${index}`),
        )
        expect(bodies.map((body) => body.publishes.length)).to.deep.equal([100, 50])
        expect(bodies[0]!.publishes[0]).to.deep.equal({ topic: "rides:r:0" })
        expect(errors).to.have.length(1)
        expect(errors[0]).to.contain("[Live] publish_rate_limited")
    })

    it("logs publish_rate_limited as an error at most once a minute, counting the rest", async function () {
        let now = 0
        const relay = new HttpLiveRelayWrapper(
            async () => refusal(429, "publish_rate_limited"),
            () => now,
        )
        await relay.publish(target, { topic: "t" })
        await relay.publish(target, { topic: "t" })
        await relay.publish(target, { topic: "t" })
        expect(errors).to.have.length(1)
        expect(errors[0]).to.contain("[Live] publish_rate_limited")
        expect(errors[0]).to.contain("publish on change, not per frame")
        now += 60_000
        await relay.publish(target, { topic: "t" })
        expect(errors).to.have.length(2)
        expect(errors[1]).to.contain("and 2 more in the last minute")
        expect(warnings).to.deep.equal([])
    })

    it('sends "changed" when the data is over the environment\'s cap', async function () {
        const bodies: unknown[] = []
        const relay = new HttpLiveRelayWrapper(async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as { data?: unknown }
            bodies.push(body)
            return body.data === undefined
                ? new Response("{}", { status: 200 })
                : refusal(413, "payload_too_large")
        })
        await relay.publish(target, { topic: "room", data: { big: true } })
        expect(bodies).to.deep.equal([{ topic: "room", data: { big: true } }, { topic: "room" }])
        expect(warnings).to.have.length(1)
        expect(errors).to.deep.equal([])
    })

    it('learns the free development 8 KB cap: later data over it goes out as "changed" at once, with a throttled warning', async function () {
        let now = 0
        const bodies: Array<{ topic: string; data?: unknown }> = []
        const relay = new HttpLiveRelayWrapper(
            async (_url, init) => {
                const body = JSON.parse(String(init?.body)) as { topic: string; data?: unknown }
                bodies.push(body)
                const size = body.data === undefined ? 0 : JSON.stringify(body.data).length
                return size > LIVE_FREE_MAX_DATA_BYTES
                    ? refusal(413, "payload_too_large")
                    : new Response("{}", { status: 200 })
            },
            () => now,
        )
        const big = { rows: "x".repeat(12 * 1024) }
        const small = { rows: "x".repeat(100) }
        // First large publish: the relay refuses it, the kernel resends "changed" and remembers the cap.
        await relay.publish(target, { topic: "board", data: big })
        expect(bodies).to.deep.equal([{ topic: "board", data: big }, { topic: "board" }])
        // Later large publishes skip the doomed post: one request each.
        bodies.length = 0
        for (let index = 0; index < 5; index++) {
            await relay.publish(target, { topic: "board", data: big })
        }
        expect(bodies).to.deep.equal(Array.from({ length: 5 }, () => ({ topic: "board" })))
        // Data under the cap still rides along.
        bodies.length = 0
        await relay.publish(target, { topic: "board", data: small })
        expect(bodies).to.deep.equal([{ topic: "board", data: small }])
        // One warning for the refusal, one for the skips; the rest held back for a minute.
        expect(warnings).to.have.length(2)
        now += 60_000
        await relay.publish(target, { topic: "board", data: big })
        expect(warnings).to.have.length(3)
        expect(warnings[2]).to.contain("and 4 more in the last minute")
        // After ten minutes the cap is learned again (the project may have been published: 16 KB).
        bodies.length = 0
        now += 10 * 60_000
        await relay.publish(target, { topic: "board", data: big })
        expect(bodies).to.have.length(2)
        expect(errors).to.deep.equal([])
    })

    it("does not learn the free cap from a refusal of data under 8 KB", async function () {
        const bodies: unknown[] = []
        const relay = new HttpLiveRelayWrapper(async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as { data?: unknown }
            bodies.push(body)
            return body.data === undefined
                ? new Response("{}", { status: 200 })
                : refusal(413, "payload_too_large")
        })
        const data = { rows: "x".repeat(1000) }
        await relay.publish(target, { topic: "t", data })
        await relay.publish(target, { topic: "t", data })
        expect(bodies).to.have.length(4)
    })

    it("never throws when the relay is unreachable", async function () {
        const relay = new HttpLiveRelayWrapper(
            async () => {
                throw new Error("connect ECONNREFUSED")
            },
            Date.now,
            async () => {},
        )
        await relay.publish(target, { topic: "t" })
        await relay.disconnectUser(target, "usr_1")
        // A lost publish is a warning; a lost disconnect (after its retries) is an error.
        expect(warnings).to.have.length(1)
        expect(errors).to.have.length(1)
        expect(errors[0]).to.contain(`disconnect failed after ${DISCONNECT_ATTEMPTS} attempts`)
    })
})
