// TestEnv first: the explicit test database and the test defaults.
import "../Utils/TestEnv.js"

import { expect } from "chai"
import express from "express"
import http from "node:http"
import type { AddressInfo } from "node:net"
import pg from "pg"

/**
 * Live tables end to end on COMMITTED writes (docs/live.md "Tables"): the
 * statement-level trigger, LISTEN in the pool's connect hook, the processId
 * claim, the 100 ms batch to the relay, the start-up self-notify check and
 * the ticket's admission through the app's own GET routes. A fake relay
 * records what reaches it. No transactional test patch: notifications are
 * delivered only at commit.
 */

interface RelayCall {
    path: string
    body: { topic?: string; publishes?: { topic: string }[] }
    at: number
}

const TABLE = "live_spec_rides"
const KEY = "specRides"

describe("Live tables (committed writes)", function () {
    this.timeout(20_000)

    const calls: RelayCall[] = []
    let relay: http.Server
    let live: typeof import("../../src/Services/Live/index.js")
    let pool: pg.Pool

    before(async function () {
        relay = http.createServer((request, response) => {
            let body = ""
            request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
            request.on("end", () => {
                calls.push({
                    path: request.url ?? "",
                    body: JSON.parse(body || "{}") as RelayCall["body"],
                    at: Date.now(),
                })
                response.setHeader("content-type", "application/json")
                response.end(JSON.stringify({ delivered: 0, results: [] }))
            })
        })
        await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve))
        process.env.LIVE_URL = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`
        process.env.LIVE_PUBLISH_KEY = `lp1.${Buffer.from("spec-env").toString("base64url")}.spec-secret`
        process.env.LIVE_TICKET_KEY = "spec-ticket-key"
        process.env.LIVE_LISTEN_IN_TESTS = "1"

        live = await import("../../src/Services/Live/index.js")
        const { setLiveRelayWrapperForTests, HttpLiveRelayWrapper } =
            await import("../../src/DependencyWrappers/LiveRelayWrapper/index.js")
        setLiveRelayWrapperForTests(new HttpLiveRelayWrapper())
        live.setLiveTopicsForTests({ [KEY]: live.liveTopic.table(TABLE, { paths: ["/api/rides"] }) })
        const { commonPool } = await import("../../src/Data/CommonPool.js")
        pool = commonPool()
        await pool.query(`DROP TABLE IF EXISTS ${TABLE}`)
        await pool.query(
            `CREATE TABLE ${TABLE} (id text PRIMARY KEY, status text NOT NULL, x integer NOT NULL DEFAULT 0)`,
        )
        await pool.query(`SELECT kernel_live_enable('${TABLE}')`)
        expect(await live.liveDeliveryOk()).to.equal(true)
        await settle()
    })

    after(async function () {
        await pool?.query(`DROP TABLE IF EXISTS ${TABLE}`)
        live?.setLiveTopicsForTests(undefined)
        await pool?.end()
        relay?.close()
    })

    beforeEach(async function () {
        await settle()
        calls.length = 0
    })

    /** Waits past the batch window so earlier writes' calls have landed. */
    async function settle(): Promise<void> {
        await live.flushWithin(500)
        await sleep(250)
    }

    async function firstCall(sinceMs: number): Promise<RelayCall> {
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
            if (calls.length > 0) return calls[0]!
            await sleep(5)
        }
        throw new Error(`no relay call within 3 s of ${sinceMs}`)
    }

    const topicsOf = (call: RelayCall): string[] => (call.body.publishes ?? []).map((one) => one.topic).sort()

    it("publishes a committed write once, to its row and table topics, in one batch within 500 ms", async function () {
        const started = Date.now()
        await pool.query(`INSERT INTO ${TABLE} (id, status) VALUES ('r1', 'requested')`)
        const call = await firstCall(started)
        expect(call.path).to.equal("/publish")
        expect(topicsOf(call)).to.deep.equal([`${KEY}:r:r1`, `${KEY}:t`])
        expect(call.at - started).to.be.below(500)
        await sleep(300)
        expect(calls).to.have.length(1)
    })

    it("coalesces a burst of writes into one call, duplicates removed", async function () {
        await pool.query(`UPDATE ${TABLE} SET x = x + 1 WHERE id = 'r1'`)
        await pool.query(`UPDATE ${TABLE} SET x = x + 1 WHERE id = 'r1'`)
        await pool.query(`INSERT INTO ${TABLE} (id, status) VALUES ('r2', 'requested')`)
        await firstCall(Date.now())
        await sleep(300)
        expect(calls).to.have.length(1)
        expect(topicsOf(calls[0]!)).to.deep.equal([`${KEY}:r:r1`, `${KEY}:r:r2`, `${KEY}:t`])
    })

    it("publishes nothing for a rolled-back write", async function () {
        const client = await pool.connect()
        try {
            await client.query("BEGIN")
            await client.query(`UPDATE ${TABLE} SET x = 99 WHERE id = 'r1'`)
            await client.query("ROLLBACK")
        } finally {
            client.release()
        }
        await sleep(400)
        expect(calls).to.have.length(0)
    })

    it("a statement over 20 rows signals the table and the row followers' bulk topic", async function () {
        await pool.query(
            `INSERT INTO ${TABLE} (id, status) SELECT 'bulk' || n, 'requested' FROM generate_series(1, 25) AS n`,
        )
        await firstCall(Date.now())
        expect(topicsOf(calls[0]!)).to.deep.equal([`${KEY}:b`, `${KEY}:t`])
    })

    it("leaves writes through other connections (psql, the console) unpublished: the claim", async function () {
        const outside = new pg.Client({ connectionString: process.env.DATABASE_URL })
        await outside.connect()
        try {
            await outside.query(`UPDATE ${TABLE} SET x = x + 1 WHERE id = 'r1'`)
        } finally {
            await outside.end()
        }
        await sleep(400)
        expect(calls).to.have.length(0)
    })

    it("reports live off when a self-notify never comes back (no LISTEN, as behind a transaction pooler)", async function () {
        const unlistened = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
        try {
            const result = await live.liveSelfNotifyCheck(unlistened)
            expect(result.ok).to.equal(false)
            expect(result.ok === false && result.reason).to.match(/did not come back/)
        } finally {
            await unlistened.end()
        }
        // The kernel pool's own check is unaffected.
        expect(await live.liveDeliveryOk()).to.equal(true)
    })

    describe("the ticket: admission through the app's own GET routes", function () {
        let server: http.Server
        let base: string

        before(async function () {
            const app = express()
            const routes = express.Router()
            routes.get("/rides/:id", async (request, response) => {
                if (request.params.id === "secret") {
                    response.status(403).json({ error: "not yours" })
                    return
                }
                const { rows } = await pool.query(`SELECT id, status FROM ${TABLE} WHERE id = $1`, [
                    request.params.id,
                ])
                if (rows.length === 0) {
                    response.status(404).json({ error: "no such ride" })
                    return
                }
                response.json(rows[0])
            })
            routes.get("/other/:id", (_request, response) => {
                response.json({ id: "someone-else" })
            })
            routes.get("/rides", async (_request, response) => {
                const { rows } = await pool.query(`SELECT id, status FROM ${TABLE} ORDER BY id LIMIT 5`)
                response.json(rows)
            })
            routes.use(live.liveQueryRoutes(app))
            app.use("/api", routes)
            server = http.createServer(app)
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
            base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        })

        after(function () {
            server?.close()
        })

        async function ticket(
            follows: unknown[],
            origin?: string,
        ): Promise<{ status: number; body: Record<string, unknown> }> {
            const response = await fetch(`${base}/api/_live/ticket`, {
                method: "POST",
                headers: { "content-type": "application/json", ...(origin === undefined ? {} : { origin }) },
                body: JSON.stringify({ follows }),
            })
            return { status: response.status, body: (await response.json()) as Record<string, unknown> }
        }

        function claims(url: string): { t: string[]; o: string | null; g?: boolean } {
            const signed = new URL(url).searchParams.get("ticket")!
            return JSON.parse(Buffer.from(signed.split(".")[1]!, "base64url").toString("utf8")) as {
                t: string[]
                o: string | null
                g?: boolean
            }
        }

        beforeEach(function () {
            live.resetLiveTicketRateForTests()
        })

        it("admits a follow whose GET answers 2xx with its ids, and refuses the rest by status", async function () {
            const { status, body } = await ticket(
                [
                    { path: "/api/rides/r1", on: KEY, ids: ["r1"] },
                    { path: "/api/rides/secret", on: KEY, ids: ["secret"] },
                    { path: "/api/rides/gone", on: KEY, ids: ["gone"] },
                    { path: "/api/rides/r1", on: KEY, ids: ["r2"] },
                    { path: "/api/rides?status=requested", on: KEY },
                ],
                "https://app.example.test",
            )
            expect(status).to.equal(200)
            expect(body.refused).to.deep.equal([
                { index: 1, status: 403 },
                { index: 2, status: 404 },
                { index: 3, status: 422 },
            ])
            const ticketBody = body.ticket as { url: string }
            expect(ticketBody.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/subscribe\?ticket=/)
            const signed = claims(ticketBody.url)
            expect(signed.t.sort()).to.deep.equal([`${KEY}:b`, `${KEY}:r:r1`, `${KEY}:t`])
            expect(signed.o).to.equal("https://app.example.test")
            expect(signed.g).to.equal(true)
        })

        it("answers ticket null when nothing is admitted, so the client polls", async function () {
            const { body } = await ticket([{ path: "/api/rides/secret", on: KEY, ids: ["secret"] }])
            expect(body).to.deep.equal({
                ticket: null,
                refused: [{ index: 0, status: 403 }],
                reason: "refused",
            })
        })

        it("refuses an undeclared table, a foreign path and bad ids before any GET", async function () {
            expect((await ticket([{ path: "/api/rides/r1", on: "nope" }])).status).to.equal(400)
            expect((await ticket([{ path: "https://evil.example/x", on: KEY }])).status).to.equal(400)
            expect((await ticket([{ path: "/api/rides/r1", on: KEY, ids: ["a:b"] }])).status).to.equal(400)
            expect((await ticket([])).status).to.equal(400)
            // A 2xx route outside the table's declared paths never admits it.
            expect((await ticket([{ path: "/api/other/r2", on: KEY, ids: ["r2"] }])).status).to.equal(400)
            expect((await ticket([{ path: "/api/health", on: KEY }])).status).to.equal(400)
            expect((await ticket([{ path: "/api/ridesX", on: KEY }])).status).to.equal(400)
        })

        it("rate-limits anonymous tickets per network: each costs admission GETs", async function () {
            live.resetLiveTicketRateForTests()
            const statuses: number[] = []
            for (let n = 0; n < 12; n++) {
                statuses.push((await ticket([{ path: "/api/rides", on: KEY }])).status)
            }
            expect(statuses.slice(0, 10).every((status) => status === 200)).to.equal(true)
            expect(statuses.slice(10)).to.deep.equal([429, 429])
            live.resetLiveTicketRateForTests()
        })
    })
})

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
