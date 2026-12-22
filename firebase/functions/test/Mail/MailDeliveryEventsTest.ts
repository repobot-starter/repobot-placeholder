import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { expect } from "chai"
import { FakeMailWrapper, setMailWrapperForTests } from "../../src/DependencyWrappers/MailWrapper/index.js"
import {
    mailProblemNotice,
    MailDeliveryUpdate,
    mailService,
    onMailDelivery,
    signMailEvent,
    verifyMailEvent,
} from "../../src/Services/Mail/index.js"
import { buildMailExpressApp } from "../../src/CloudFunctions/Mail.js"

const SECRET = "mail-events-secret-for-tests"

/** A mail.delivery event shaped exactly as the platform builds it (MailInboundService.recordDelivery). */
function deliveryEvent(options: {
    eventId: string
    messageId?: string
    key?: string | null
    state: string
    at: string
    recipients?: string[]
    detail?: string | null
}): Record<string, unknown> {
    return {
        id: options.eventId,
        type: "mail.delivery",
        createdAt: options.at,
        message: {
            id: options.messageId ?? "mmg_receipt1",
            kind: "customer",
            thread: "mth_1",
            tags: [],
            to: ["buyer@example.test"],
            deliveredTo: [],
            idempotencyKey: options.key === undefined ? "receipt:order_1" : options.key,
        },
        delivery: {
            state: options.state,
            detail: options.detail ?? null,
            at: options.at,
            recipients: options.recipients ?? [],
        },
    }
}

describe("Mail: the app hears about bounces (signed mail.delivery events on mail__request__api)", function () {
    let server: Server
    let baseUrl: string
    let savedSecret: string | undefined
    const removers: Array<() => void> = []

    beforeEach(function (done) {
        savedSecret = process.env.MAIL_EVENTS_SECRET
        process.env.MAIL_EVENTS_SECRET = SECRET
        server = createServer(buildMailExpressApp())
        server.listen(0, "127.0.0.1", () => {
            baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
            done()
        })
    })

    afterEach(function (done) {
        for (const remove of removers.splice(0)) remove()
        setMailWrapperForTests(undefined)
        if (savedSecret === undefined) delete process.env.MAIL_EVENTS_SECRET
        else process.env.MAIL_EVENTS_SECRET = savedSecret
        server.close(() => done())
    })

    /** Posts one event as the platform does; `sign` can spoil the signature or the time. */
    async function post(
        event: Record<string, unknown>,
        sign: { secret?: string; timestamp?: number; signature?: string } = {},
    ): Promise<{ status: number; body: Record<string, unknown> }> {
        const body = JSON.stringify(event)
        const timestamp = String(sign.timestamp ?? Math.floor(Date.now() / 1000))
        const response = await fetch(`${baseUrl}/events`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Spaceboy-Mail-Event-Id": String(event.id),
                "X-Spaceboy-Mail-Timestamp": timestamp,
                "X-Spaceboy-Mail-Signature":
                    sign.signature ?? signMailEvent(sign.secret ?? SECRET, timestamp, body),
            },
            body,
        })
        return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    }

    function listen(): MailDeliveryUpdate[] {
        const heard: MailDeliveryUpdate[] = []
        removers.push(onMailDelivery((update) => void heard.push(update)))
        return heard
    }

    describe("signature", function () {
        it("verifies the platform's scheme: v1=HMAC-SHA256 of '<timestamp>.<body>', within five minutes", function () {
            const now = new Date("2026-12-17T12:00:00Z")
            const ts = String(now.getTime() / 1000)
            const signature = signMailEvent(SECRET, ts, "{}")
            expect(signature).to.match(/^v1=[0-9a-f]{64}$/)
            const check = (overrides: Partial<Parameters<typeof verifyMailEvent>[0]>): string =>
                verifyMailEvent({
                    secret: SECRET,
                    timestampSeconds: ts,
                    signature,
                    body: "{}",
                    now,
                    ...overrides,
                })
            expect(check({})).to.equal("ok")
            expect(check({ signature: `v1=${"0".repeat(64)}, ${signature}` })).to.equal("ok")
            expect(check({ body: "{ }" })).to.equal("bad_signature")
            expect(check({ secret: "another" })).to.equal("bad_signature")
            expect(check({ signature: "v1=short" })).to.equal("bad_signature")
            expect(check({ signature: undefined })).to.equal("unsigned")
            expect(check({ timestampSeconds: "soon" })).to.equal("unsigned")
            expect(check({ now: new Date(now.getTime() + 301_000) })).to.equal("expired")
            expect(check({ now: new Date(now.getTime() - 301_000) })).to.equal("expired")
            expect(check({ now: new Date(now.getTime() + 299_000) })).to.equal("ok")
        })

        it("records a validly signed event (200)", async function () {
            const answer = await post(
                deliveryEvent({ eventId: "mev_ok", state: "delivered", at: "2026-12-17T12:00:00Z" }),
            )
            expect(answer.status).to.equal(200)
            expect(answer.body).to.deep.equal({ status: "recorded", changed: true, delivery: "delivered" })
        })

        it("refuses a wrong signature or secret with 401 and records nothing", async function () {
            const heard = listen()
            const event = deliveryEvent({ eventId: "mev_bad", state: "bounced", at: "2026-12-17T12:00:00Z" })
            expect((await post(event, { secret: "not-the-secret" })).status).to.equal(401)
            expect((await post(event, { signature: "v1=deadbeef" })).status).to.equal(401)
            expect((await post(event, { signature: "" })).body).to.deep.equal({ error: "unsigned" })
            expect(heard).to.have.length(0)
            expect((await mailService.status("mmg_receipt1"))?.delivery).to.not.equal("bounced")
        })

        it("refuses an expired timestamp (a replayed capture) with 401", async function () {
            const old = Math.floor(Date.now() / 1000) - 600
            const answer = await post(
                deliveryEvent({ eventId: "mev_old", state: "bounced", at: "2026-12-17T12:00:00Z" }),
                {
                    timestamp: old,
                },
            )
            expect(answer).to.deep.equal({ status: 401, body: { error: "expired" } })
        })

        it("answers 503 (so the platform retries) while MAIL_EVENTS_SECRET is not staged", async function () {
            delete process.env.MAIL_EVENTS_SECRET
            const answer = await post(
                deliveryEvent({ eventId: "mev_nosecret", state: "sent", at: "2026-12-17T12:00:00Z" }),
            )
            expect(answer.status).to.equal(503)
        })
    })

    describe("idempotency and order", function () {
        it("a repeated event is acknowledged and changes nothing; the handler ran once", async function () {
            const heard = listen()
            const event = deliveryEvent({
                eventId: "mev_twice",
                state: "bounced",
                at: "2026-12-17T12:00:05Z",
            })
            expect((await post(event)).body).to.deep.equal({
                status: "recorded",
                changed: true,
                delivery: "bounced",
            })
            expect((await post(event)).body).to.deep.equal({ status: "duplicate" })
            expect(heard.map((update) => update.delivery)).to.deep.equal(["bounced"])
        })

        it("out of order: a late 'delivered' or 'sent' never hides the bounce; the handler hears only changes", async function () {
            const heard = listen()
            await post(
                deliveryEvent({
                    eventId: "mev_b",
                    state: "bounced",
                    at: "2026-12-17T12:00:05Z",
                    recipients: ["buyer@example.test"],
                }),
            )
            const late = await post(
                deliveryEvent({ eventId: "mev_d", state: "delivered", at: "2026-12-17T12:00:03Z" }),
            )
            await post(deliveryEvent({ eventId: "mev_s", state: "sent", at: "2026-12-17T12:00:01Z" }))
            expect(late.body).to.deep.equal({ status: "recorded", changed: false, delivery: "delivered" })
            expect(heard.map((update) => update.delivery)).to.deep.equal(["bounced"])
            expect((await mailService.status("mmg_receipt1"))?.delivery).to.equal("bounced")
        })

        it("in order: sent, then delayed (no change), then delivered", async function () {
            const heard = listen()
            await post(deliveryEvent({ eventId: "mev_1", state: "sent", at: "2026-12-17T12:00:01Z" }))
            await post(deliveryEvent({ eventId: "mev_2", state: "delayed", at: "2026-12-17T12:00:02Z" }))
            await post(deliveryEvent({ eventId: "mev_3", state: "delivered", at: "2026-12-17T12:00:03Z" }))
            expect(heard.map((update) => update.delivery)).to.deep.equal(["sent", "delivered"])
        })

        it("a handler that throws answers 500; the platform's retry runs it again, then it settles", async function () {
            let calls = 0
            removers.push(
                onMailDelivery(() => {
                    calls += 1
                    if (calls === 1) throw new Error("the app's database blinked")
                }),
            )
            const event = deliveryEvent({
                eventId: "mev_retry",
                state: "complained",
                at: "2026-12-17T12:00:05Z",
            })
            expect((await post(event)).status).to.equal(500)
            expect((await post(event)).body).to.deep.equal({
                status: "recorded",
                changed: true,
                delivery: "complained",
            })
            expect((await post(event)).body).to.deep.equal({ status: "duplicate" })
            expect(calls).to.equal(2)
        })

        it("answers mail.inbound 501 (not handled), so the platform keeps it on its undelivered list", async function () {
            const answer = await post({ id: "mev_in", type: "mail.inbound", message: { id: "mmg_in" } })
            expect(answer.status).to.equal(501)
            expect(answer.body.status).to.equal("not_handled")
        })

        it("a second recipient's bounce of the same message adds its address and runs the handlers again", async function () {
            const heard = listen()
            const at = "2026-12-17T12:00:05Z"
            await post(
                deliveryEvent({ eventId: "mev_a", state: "bounced", at, recipients: ["a@example.test"] }),
            )
            const second = await post(
                deliveryEvent({ eventId: "mev_b2", state: "bounced", at, recipients: ["b@example.test"] }),
            )
            expect(second.body).to.deep.equal({ status: "recorded", changed: true, delivery: "bounced" })
            const again = await post(
                deliveryEvent({ eventId: "mev_b3", state: "bounced", at, recipients: ["a@example.test"] }),
            )
            expect(again.body).to.include({ changed: false })
            expect(heard.map((update) => update.recipients)).to.deep.equal([
                ["a@example.test"],
                ["a@example.test", "b@example.test"],
            ])
        })

        it("a provider 'failed' is moved on by a later delivery report, as on the platform", async function () {
            await post(deliveryEvent({ eventId: "mev_f", state: "failed", at: "2026-12-17T12:00:01Z" }))
            await post(deliveryEvent({ eventId: "mev_fd", state: "delivered", at: "2026-12-17T12:00:02Z" }))
            expect((await mailService.status("mmg_receipt1"))?.delivery).to.equal("delivered")
        })
    })

    describe("status() and the app's hook", function () {
        it("a bounce reported by event surfaces in status(id) and status(key), final, though the gateway still says sent", async function () {
            const fake = new FakeMailWrapper()
            setMailWrapperForTests(fake)
            const sent = await mailService.sendTemplatedMailResult({
                toEmail: "buyer@example.test",
                templateKey: "purchaseReceipt",
                variables: { productName: "Film", amountLabel: "$9.00", orderReference: "WR-2" },
                idempotencyKey: "receipt:order_9",
            })
            expect(sent.outcome).to.equal("sent")
            expect((await mailService.status(sent.id!))?.delivery).to.equal("sent")

            await post(
                deliveryEvent({
                    eventId: "mev_bounce",
                    messageId: sent.id!,
                    key: sent.idempotencyKey,
                    state: "bounced",
                    at: new Date().toISOString(),
                    recipients: ["buyer@example.test"],
                    detail: "550 5.1.1 Mailbox does not exist",
                }),
            )
            for (const lookup of [sent.id!, sent.idempotencyKey]) {
                const status = await mailService.status(lookup)
                expect(status).to.include({
                    delivery: "bounced",
                    final: true,
                    id: sent.id,
                    idempotencyKey: "receipt:order_9",
                    message: "550 5.1.1 Mailbox does not exist",
                })
            }
        })

        it("the starter's example: a bounce becomes \"we couldn't reach that address\" for the order", async function () {
            // As in Services/Mail/AppMailDeliveryHandlers.ts.
            const problems = new Map<string, string>()
            removers.push(
                onMailDelivery((update) => {
                    const notice = mailProblemNotice(update.delivery)
                    if (notice === undefined || update.idempotencyKey === null) return
                    problems.set(update.idempotencyKey.replace(/^receipt:/, ""), notice)
                }),
            )
            await post(deliveryEvent({ eventId: "mev_ok_1", state: "delivered", at: "2026-12-17T12:00:01Z" }))
            expect(problems.size).to.equal(0)
            await post(deliveryEvent({ eventId: "mev_b_1", state: "bounced", at: "2026-12-17T12:00:02Z" }))
            expect(problems.get("order_1")).to.match(/^We couldn't reach that address/)
            expect(mailProblemNotice("delivered")).to.equal(undefined)
        })
    })
})
